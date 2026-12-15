mod db;
mod protocol;

use db::Reader;
use protocol::{MAX_REQUEST_BYTES, MAX_RESPONSE_BYTES, run_request};
use serde_json::{Value, json};
use std::{
    env, fs,
    io::{self, BufRead, BufReader, Read, Write},
    os::unix::{
        fs::{DirBuilderExt, FileTypeExt, MetadataExt, PermissionsExt},
        net::{UnixListener, UnixStream},
    },
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    thread,
    time::Duration,
};

fn bad_request() -> Value {
    json!({"id":0,"ok":false,"error":"bad_request"})
}
fn serve_connection(mut stream: UnixStream, reader: &Reader) -> io::Result<()> {
    stream.set_read_timeout(Some(Duration::from_secs(10)))?;
    stream.set_write_timeout(Some(Duration::from_secs(10)))?;
    let mut input = BufReader::new(stream.try_clone()?);
    loop {
        let mut line = Vec::new();
        let size = input
            .by_ref()
            .take(MAX_REQUEST_BYTES + 1)
            .read_until(b'\n', &mut line)?;
        if size == 0 {
            return Ok(());
        }
        let oversized = size as u64 > MAX_REQUEST_BYTES || line.last() != Some(&b'\n');
        let response = if oversized {
            bad_request()
        } else {
            serde_json::from_slice(&line)
                .map(|raw| run_request(reader, raw))
                .unwrap_or_else(|_| bad_request())
        };
        let mut encoded = serde_json::to_vec(&response)?;
        if encoded.len() > MAX_RESPONSE_BYTES {
            encoded = serde_json::to_vec(
                &json!({"id":response["id"],"ok":false,"error":"query_failed"}),
            )?;
        }
        encoded.push(b'\n');
        stream.write_all(&encoded)?;
        if oversized {
            return Ok(());
        }
    }
}
fn socket_listener(path: &Path) -> io::Result<UnixListener> {
    use std::os::unix::ffi::OsStrExt;
    if path.as_os_str().as_bytes().len() > 100 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "The socket path is too long.",
        ));
    }
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidInput,
                "The socket needs a parent folder.",
            )
        })?;
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(parent)?;
    let metadata = fs::symlink_metadata(parent)?;
    // The socket folder must belong to the reader user and must not be a symlink.
    let uid = unsafe { libc::geteuid() };
    if !metadata.is_dir() || metadata.file_type().is_symlink() || metadata.uid() != uid {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "The socket folder is not private.",
        ));
    }
    fs::set_permissions(parent, fs::Permissions::from_mode(0o700))?;
    match fs::symlink_metadata(path) {
        Ok(metadata) => {
            if !metadata.file_type().is_socket() || metadata.uid() != uid {
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "The socket path is in use.",
                ));
            }
            if UnixStream::connect(path).is_ok() {
                return Err(io::Error::new(
                    io::ErrorKind::AddrInUse,
                    "The reader already runs.",
                ));
            }
            fs::remove_file(path)?;
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => (),
        Err(error) => return Err(error),
    }
    let listener = UnixListener::bind(path)?;
    fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
    Ok(listener)
}
fn run() -> io::Result<()> {
    // The process creates only private socket files. It never changes the database permissions.
    unsafe {
        libc::umask(0o077);
    }
    let mut args = env::args_os().skip(1);
    let mut db_path: Option<PathBuf> = None;
    let mut socket_path: Option<PathBuf> = None;
    while let Some(arg) = args.next() {
        if arg == "--version" {
            println!(
                "warden-whatsapp-reader {} {}",
                env!("CARGO_PKG_VERSION"),
                env!("WARDEN_READER_BUILD_ID")
            );
            return Ok(());
        }
        let target = if arg == "--db" {
            &mut db_path
        } else if arg == "--socket" {
            &mut socket_path
        } else {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Use --db and --socket.",
            ));
        };
        if target.is_some() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Do not repeat an argument.",
            ));
        }
        *target = args.next().map(PathBuf::from);
        if target.is_none() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "An argument needs a value.",
            ));
        }
    }
    let (Some(db_path), Some(socket_path)) = (db_path, socket_path) else {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Use --db and --socket.",
        ));
    };
    let listener = socket_listener(&socket_path)?;
    let reader = Arc::new(Reader::new(db_path));
    let active = Arc::new(AtomicUsize::new(0));
    eprintln!("warden-whatsapp-reader listening");
    for connection in listener.incoming() {
        let stream = connection?;
        if active.fetch_add(1, Ordering::AcqRel) >= 32 {
            active.fetch_sub(1, Ordering::AcqRel);
            continue;
        }
        let reader = Arc::clone(&reader);
        let active = Arc::clone(&active);
        thread::spawn(move || {
            let _ = serve_connection(stream, &reader);
            active.fetch_sub(1, Ordering::AcqRel);
        });
    }
    Ok(())
}
fn main() {
    if let Err(error) = run() {
        // Only fixed startup messages are printed. Database and message details stay private.
        match error.kind() {
            io::ErrorKind::InvalidInput => eprintln!("{error}"),
            _ => eprintln!("The WhatsApp reader could not start."),
        }
        std::process::exit(1);
    }
}

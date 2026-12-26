/**
 * The one Codex setup, for Codex CLI and Codex Desktop. Both read ~/.codex/config.toml, and only Codex CLI gets the variables of
 * a shell, so the token is in http_headers. The Agents page, setup and the docs use this text.
 *
 * The command updates that file with /usr/bin/perl: macOS and the common Linux systems have it, and the script needs only its core.
 * On a new Mac, python3 is a stub that asks for the Xcode command line tools, and there is no Node. Ruby is there, but it is
 * version 2.6 without a TOML parser, and most Linux systems do not have it.
 */

/** The seconds that Codex waits for a tool: longer than a resolver retry and the 120 second approval wait. */
const TOOL_TIMEOUT = "tool_timeout_sec = 150";

/** A TOML basic string. */
const tomlString = (value: string): string =>
  `"${value.replace(/["\\]/g, "\\$&").replace(/[\x00-\x1f\x7f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`)}"`;

/** The entry to copy by hand. <token> stands for the token. */
export const codexToml = (url: string, timeout = false): string =>
  ["[mcp_servers.warden]", `url = ${tomlString(url)}`, 'http_headers = { Authorization = "Bearer <token>" }', ...(timeout ? [TOOL_TIMEOUT] : [])].join("\n");

/**
 * The steps to edit the file by hand, with code in backticks. The Agents page, setup and the docs show the same steps, after the entry.
 * They must be correct for every valid TOML file, so they name no edit that depends on the form of the entry: a case that needs one
 * goes to the command. An escaped name always has a backslash, so the search in step 3 finds each way to write mcp_servers.
 * Step 1 does not use ls, because an alias can make it follow links. The test with -x finds a folder that hides what is in it.
 * An editor can write in place, and then each hard link to the file gets the token. So find must confirm a regular file with one link:
 * without an answer from find, the check prints STOP. The command has no such risk, because it replaces the file.
 */
export const CODEX_STEPS: readonly string[] = Object.freeze([
  "Run `if [ -e ~/.codex ] && [ ! -x ~/.codex ] || [ -L ~/.codex ] || [ -L ~/.codex/config.toml ] || { [ -e ~/.codex/config.toml ] && [ -z \"$(/usr/bin/find ~/.codex/config.toml -type f -links 1)\" ]; }; then echo STOP; else echo OK; fi` and continue only if it prints OK. If not, a path is a symbolic link, the file has a hard link or is not a regular file, or you cannot open the folder: the token could go into a shared folder or a repository.",
  "If the file does not exist, run `mkdir -p ~/.codex` and `touch ~/.codex/config.toml`. Before you add the token, always run `chmod 600 ~/.codex/config.toml`. If one of these commands fails, stop.",
  "Search the file for `mcp_servers` and for a backslash (`\\`), because an escape can hide a name. If you find neither, add the text above on a new line at the end of the file.",
  "Do not edit by hand if the Warden entry has `command`, `args`, `env`, `env_vars`, `cwd`, `bearer_token`, `http_headers_helper`, or `Authorization` (in any letter case) in `env_http_headers` or more than once in `http_headers`. Also do not edit by hand if `url` must change to another server (scheme, host or port) and the entry has other headers in `http_headers` or `env_http_headers`: Codex would send them to the new server. The setup command also refuses such an entry. Leave the file as it is and ask for help.",
  "If the file has a Warden entry with `url` and with `Authorization` in `http_headers`, set these two to the values above, in place. Remove `bearer_token_env_var` (inside braces, also remove one comma next to it). Keep the other settings. The entry can have any form: a table, a quoted name such as `[mcp_servers.\"\\u0077arden\"]`, dotted keys, or braces. Never add a second Warden entry, and never put a `[table]` header inside braces.",
  "In all other cases, do not edit by hand. Use the setup command. If the command refuses, leave the file as it is and ask for help.",
]);

/**
 * The script. It reads the token from its input and the address from MCP_URL. It parses the whole file, changes only the values of
 * the Warden entry, parses the result, and compares all other values before it replaces the file. When it does not know a form, it
 * changes nothing. A symlink at ~/.codex or at the file also stops it: a rename would replace the link, and a write through it could
 * put the token in a shared folder of dotfiles.
 *
 * Other headers can hold secrets for the server of the old address. So with other headers, the new address must have the same origin.
 * An address that the script does not fully know, such as one with a user name, has no origin and must stay the same.
 *
 * Two runs wait for each other with a lock file, which stays in ~/.codex: if a run deleted it, a waiting run would hold a lock on a
 * file that is gone. Codex and editors do not take this lock. For them, the script compares the file again as its last step before the
 * rename. No system call of Perl can compare and replace in one step, so a very short time between these two steps remains.
 *
 * A path is a list of keys. Its text is the length and the characters of each key, because a key can hold any character, also U+0000.
 * The parser is as strict as TOML 1.0, and it also refuses an integer of more than 64 bits, as Codex does.
 *
 * Rules for this text, because people paste it in a terminal: no single quote (\x27), no exclamation mark (an interactive bash
 * expands it), no tab, only ASCII, and at most 80 characters in a line.
 */
const UPDATER = String.raw`
use strict; use Fcntl qw(:DEFAULT :flock); use IO::Handle; use POSIX ();
my $dir = "$ENV{HOME}/.codex"; my $file = "$dir/config.toml";
my $why = "the file is not valid TOML"; my $made;
sub stop {
  unlink $made if defined $made;
  print STDERR "Nothing changed: ", $_[0] || $why, ".\n",
    "Fix this, or follow the manual steps in the Warden setup.\n",
    "Never add the token through a symlink.\n";
  exit 1;
}
sub quote {
  my $t = shift; $t =~ s/(["\\])/\\$1/g;
  $t =~ s/([\x00-\x1f\x7f])/sprintf "\\u%04X", ord $1/ge; "\"$t\"";
}

# A small TOML parser. It records where each value is, and stops at an error.
my ($s, %seen, %span, %kids, %count, @lines);
my $c = qr/[^\x00-\x08\x0a-\x1f\x7f]/;
my $gap = qr/(?:[ \t]|(?:#$c*)?\r?\n)*+/;
my $x = qr/[0-9a-fA-F]/; my $u = qr/[0-9abcefABCEF]$x{3}|[dD][0-7]$x{2}/;
my $esc = qr/\\(?:[btnfr"\\]|u$u|U(?:0000$u|(?:000[1-9a-fA-F]|0010)$x{4}))/;
my $str = qr/"(?:(?=[^"\\])$c|$esc)*+"|\x27(?:(?=[^\x27])$c)*+\x27/;
my $long = qr/"{3}(?:(?=[^"\\])(?:$c|\r?\n)|$esc|\\[ \t]*\r?\n
  |"{1,2}(?=[^"]))*+"{3,5}
  |\x27{3}(?:(?=[^\x27])(?:$c|\r?\n)|\x27{1,2}(?=[^\x27]))*+\x27{3,5}/x;
my $d = qr/[0-9](?:_?[0-9])*+/;
my $hm = qr/(?:[01][0-9]|2[0-3]):[0-5][0-9]/;
my $time = qr/$hm:[0-5][0-9](?:\.[0-9]+)?/; # no leap second
my $day = qr/[0-9]{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12][0-9]|3[01])/;
my $date = qr/$day(?:[Tt ]$time(?:[Zz]|[+-]$hm)?)?/;
my $int = qr/0x$x(?:_?$x)*|0o[0-7](?:_?[0-7])*
  |0b[01](?:_?[01])*/x;
my $num = qr/[+-]?(?:inf|nan|(?:0|(?=[1-9])$d)(?:\.$d)?(?:[eE][+-]?$d)?)/;
my $plain = qr/$long|$str|true|false|$date|$time|$int|$num/;
# The text of a path, and the names of the keys that are directly in a table.
sub path { join "", map { length($_) . ":$_" } @_ }
sub names {
  my $p = path(@_); my @names;
  for (sort keys %seen) {
    next unless index($_, $p) == 0 and length $_ > length $p;
    my $rest = substr $_, length $p; my ($n) = $rest =~ /^([0-9]+):/;
    my $name = substr $rest, 1 + length $n;
    push @names, $name if length $name == $n;
  }
  @names;
}
sub raw { my $r = $span{$_[0]}; $r ? substr $s, $$r[0], $$r[1] - $$r[0] : "" }
sub text { # the characters of a string on one line, or of a bare key
  my $k = shift;
  my %e = (b => "\b", t => "\t", n => "\n", f => "\f", r => "\r");
  if ($k =~ s/^"(.*)"$/$1/) {
    $k =~ s/\\(?:u(.{4})|U(.{8})|(.))/
      $3 ? $e{$3} || $3 : chr hex($1 || $2)/gex;
  } else { $k =~ s/^\x27(.*)\x27$/$1/ }
  $k;
}
sub key {
  my @k;
  do {
    $s =~ /\G[ \t]*(?:([A-Za-z0-9_-]+)|($str))[ \t]*/gc or stop();
    push @k, text(defined $1 ? $1 : $2);
  } while $s =~ /\G\./gc;
  @k;
}
sub valid { # the days of a month, and integers of 64 bits
  my $v = shift; $v =~ tr/_//d;
  if ($v =~ /^([0-9]{4})-([0-9]{2})-([0-9]{2})/) {
    my ($y, $m, $n) = ($1, $2, $3);
    my $leap = ($y % 4 == 0 and $y % 100 || $y % 400 == 0) ? 1 : 0;
    return $n <= ($m == 2 ? 28 + $leap : 30 + ($m + int($m / 8)) % 2);
  }
  if ($v =~ /^([+-]?)([0-9]+)\z/) {
    my ($n, $max) = ($2, "922337203685477580" . ($1 eq "-" ? 8 : 7));
    return (length $n < 19 or length $n == 19 && $n le $max);
  }
  $v =~ s/^(0[xob])0+/$1/; # zeros at the start do not count
  not $v =~ /^(?:0x(?:[89a-fA-F]$x{15}|$x{17})|0o[1-7][0-7]{21}|0b1[01]{63})/;
}
sub pair { # key = value, in the table @_
  my @k = key(); my @p = (@_, @k);
  $s =~ /\G=[ \t]*/gc or stop();
  for my $i (@_ + 1 .. $#p) {
    # A dotted key cannot extend an implicit table: Codex refuses that form.
    my $t = \$seen{path(@p[0 .. $i - 1])};
    $$t ||= "dotted"; stop() if $$t ne "dotted";
  }
  stop() if $seen{path(@p)}; $seen{path(@p)} = "value";
  value(@p); $k[0];
}
sub value {
  my $p = path(@_); my $from = pos $s;
  if ($s =~ /\G\[$gap/gc) {
    for (my $i = 0; substr($s, pos $s, 1) ne "]"; $i++) {
      value(@_, "#$i"); $s =~ /\G$gap(?:,$gap|(?=\]))/gc or stop();
    }
    pos($s)++;
  } elsif ($s =~ /\G\{[ \t]*/gc) {
    $kids{$p} = [];
    if ($s =~ /\G(?=[^}])/) {
      do {
        $s =~ /\G[ \t]*/gc; my $at = pos $s; my $k = pair(@_);
        push @{$kids{$p}}, [$k, substr $s, $at, pos($s) - $at];
        $s =~ /\G[ \t]*/gc;
      } while $s =~ /\G,/gc;
    }
    $s =~ /\G\}/gc or stop();
  } else { $s =~ /\G($plain)/gc && valid($1) or stop() }
  $span{$p} = [$from, pos $s];
}
sub header {
  my $list = $_[0] eq "[["; my @k = key(); my $last = pop @k; my @t;
  $s =~ /\G\]/gc or stop() for 1 .. length $_[0];
  for (@k) {
    push @t, $_; my $p = path(@t);
    stop() if ($seen{$p} ||= "parent") eq "value";
    push @t, "#$count{$p}" if $count{$p};
  }
  push @t, $last; my $p = path(@t);
  my $free = $list ? "list" : "parent";
  stop() if ($seen{$p} ||= $free) ne $free;
  if ($list) { push @t, "#" . ++$count{$p} } else { $seen{$p} = "table" }
  @t;
}
sub parse {
  $s = shift; pos($s) = 0; my @t;
  %seen = (); %span = (); %kids = (); %count = (); @lines = ();
  while ($s =~ /\G$gap/gc, pos($s) < length $s) {
    my $at = pos $s; my $k;
    if ($s =~ /\G(\[\[?)/gc) { @t = header($1) } else { $k = pair(@t) }
    $s =~ /\G[ \t]*(?:#$c*)?\r?\n/gc or stop();
    push @lines, [path(@t), $k, $at, pos $s];
  }
}

# The bytes of the file and what identifies it, or nothing without a file.
sub missing {
  POSIX::errno() == POSIX::ENOENT() or stop("~/.codex cannot be read"); ();
}
sub folder {
  lstat $dir or return missing();
  stop("~/.codex is a symlink") if -l _;
  stop("~/.codex is not a folder") unless -d _;
  1;
}
sub id { "@_[0, 1, 7, 9, 10]" } # device, inode, size, mtime, ctime
sub load {
  folder() or return;
  my @old = lstat $file or return missing();
  stop("config.toml is a symlink") if -l _;
  stop("config.toml is not a regular file") unless -f _;
  my $bad = "config.toml cannot be read";
  sysopen my $in, $file, O_RDONLY | O_NOFOLLOW or stop($bad);
  binmode $in; local $/; my $bytes = <$in>; my @new = stat $in;
  my $id = id(@old);
  stop($bad) if not defined $bytes or $in->error or not close $in;
  # Look at the name again: another program can replace the file at any time.
  stop("config.toml changed during the update") unless $id eq id(@new)
    and length $bytes == $new[7] and $id eq id(lstat $file);
  ($bytes, $id);
}
sub utf8 { # Perl also decodes surrogates and numbers above U+10FFFF
  utf8::decode($_[0]) and not $_[0] =~ /[\x{d800}-\x{dfff}]|[^\0-\x{10ffff}]/;
}
sub eol { substr($_[0], 0, $_[1]) =~ /(\r?\n)[^\n]*\z/ ? $1 : "\n" }

my $url = $ENV{MCP_URL}; my $token = join "", <STDIN>;
utf8($token) && utf8($url) or stop("the token or the address is not UTF-8");
$token =~ s/^\s+|\s+$//g;
stop("there is no token") unless length $token;
stop("put the MCP address in place of $url") unless $url =~ m{^https?://};

# Another run waits here until this one ends. The lock file stays.
my $no = "cannot write in ~/.codex"; my $lock = "$dir/.config.toml.warden-lock";
mkdir $dir, 0700; folder() or stop($no);
if (lstat $lock) { stop("$lock is not a regular file") unless -f _ }
else { missing() }
sysopen my $held, $lock, O_RDWR | O_CREAT | O_NOFOLLOW, 0600 or stop($no);
flock $held, LOCK_EX or stop("~/.codex cannot be locked");

my ($bytes, $id) = load(); my $text = defined $id ? $bytes : "";
utf8($text) or stop("the file is not UTF-8");
stop() if $text =~ /\r\z/;
$text .= eol($text, length $text) if $text =~ /[^\n]\z/;
parse($text);

my @w = ("mcp_servers", "warden"); my @h = (@w, "http_headers");
my ($m, $w, $h) = (path("mcp_servers"), path(@w), path(@h));
my $old = "bearer_token_env_var"; my $wait = "tool_timeout_sec";
sub kind { $seen{$_[0]} || "" }
sub auth { grep { lc $_ eq "authorization" } names(@_) }
# Codex rejects these keys next to url, or they also set Authorization.
my @other = qw(command args env env_vars cwd bearer_token http_headers_helper);
for my $k (@other) {
  stop("the Warden entry has $k") if kind(path(@w, $k));
}
stop("the Warden entry has env_http_headers for Authorization")
  if auth(@w, "env_http_headers");
my @auth = auth(@h);
stop("the Warden entry has a form that this command does not know")
  if @auth > 1 or grep { kind($_) eq "list" } $m, $w, $h
  or grep { kind($_) eq "dotted" } $w, $h
  or grep { kind($_) eq "value" and not $kids{$_} } $m, $w, $h
  or grep { kind($_) and kind($_) ne "value" }
    map { path(@w, $_) } "url", $old, $wait;
# Other headers can be secrets of the old server. Do not send them to another.
sub origin {
  $_[0] =~ m{^(https?)://([a-z0-9_.-]+|\[[0-9a-f:.]+\])
    (?::([0-9]+))?(?:[/?\#]|\z)}xi or return "";
  join " ", lc $1, lc $2, defined $3 ? $3 + 0 : lc $1 eq "http" ? 80 : 443;
}
my $was = text(raw(path(@w, "url")));
stop("the address is for another server, and the entry has other headers")
  if names(@h) + names(@w, "env_http_headers") > @auth
  and $was ne $url and (origin($was) eq "" or origin($was) ne origin($url));

# An inline table with new pairs, and its old pairs without the names in $drop.
sub table {
  my ($p, $drop, @new) = @_; my %drop = map { ($_ => 1) } @$drop;
  push @new, map { $drop{$$_[0]} ? () : $$_[1] } @{$kids{$p} || []};
  "{ " . join(", ", @new) . " }";
}
my $bearer = quote("Bearer $token"); my $address = quote($url); my @edits;
sub fill { # set a value, or add it after the header of the table @$t
  my ($t, @set) = @_; my $p = path(@$t); my $add = "";
  my ($top) = grep { $$_[0] eq $p and not defined $$_[1] } @lines;
  my $nl = eol($text, $$top[3]);
  for (@set) {
    my $at = $span{path(@$t, $$_[0])};
    if ($at) { push @edits, [@$at, $$_[1]] }
    else { $add .= "$$_[0] = $$_[1]$nl" }
  }
  push @edits, [$$top[3], $$top[3], $add];
}
my @set = (["url", $address]);
push @set, ["http_headers", table($h, \@auth, "Authorization = $bearer")]
  unless kind($h) eq "table";
my $timed = kind(path(@w, $wait)); push @set, [$wait, 150] unless $timed;
my @pairs = map { "$$_[0] = $$_[1]" } @set;
my $inline = table($w, ["url", "http_headers", $old], @pairs);
if ($kids{$w}) { push @edits, [@{$span{$w}}, $inline] }
elsif ($kids{$m}) {
  push @edits, [@{$span{$m}}, table($m, [], "warden = $inline")];
} elsif (kind($w) eq "table") {
  fill(\@w, @set);
  for (grep { $$_[0] eq $w and defined $$_[1] and $$_[1] eq $old } @lines) {
    # Remove the line. With a comment, remove only the part before it.
    my ($from, $to) = @$_[2, 3]; my $end = $span{path(@w, $old)}[1];
    if (substr($text, $end, $to - $end) =~ /^([ \t]*)#/) {
      $to = $end + length $1;
    } else { $from-- while substr($text, $from - 1, 1) =~ /[ \t]/ }
    push @edits, [$from, $to, ""];
  }
} else {
  push @edits, [length $text, length $text, join eol($text, length $text),
    ($text eq "" ? () : ""), "[mcp_servers.warden]", @pairs, ""];
}
my $name = "Authorization";
if (kind($h) eq "table") {
  $name = $auth[0] if @auth; fill(\@h, [$name, $bearer]);
}

# Change the text from its end to its start. Then check the result.
sub others { # all that the update must not change
  my %own = map { ($_ => 1) } $m, $w, $h, path(@w, "url"), path(@w, $old),
    ($timed ? () : path(@w, $wait)), map { path(@h, $_) } auth(@h);
  my %all = (%seen, %span);
  path(map { ($_, kind($_), raw($_)) } grep { not $own{$_} } sort keys %all);
}
my $before = others();
substr($text, $$_[0], $$_[1] - $$_[0]) = $$_[2]
  for sort { $$b[0] <=> $$a[0] or $$b[1] <=> $$a[1] } @edits;
$why = "the new text did not pass its check";
parse($text); @auth = auth(@h);
stop() unless others() eq $before and raw(path(@w, "url")) eq $address
  and @auth == 1 and raw(path(@h, $name)) eq $bearer
  and not $seen{path(@w, $old)} and $seen{path(@w, $wait)};

# Write a private file next to the old one, then replace the old one.
utf8::encode($text); my $new = "$file.$$";
sysopen my $out, $new, O_WRONLY | O_CREAT | O_EXCL, 0600 or stop($no);
$made = $new; binmode $out;
print($out $text) && close($out) or stop($no);
chmod(0600, $new) == 1 && ((stat $new)[2] & 07777) == 0600
  or stop("the file cannot be made private");
# The last check. Only the rename comes after it.
my ($now, $nid) = load();
stop("config.toml changed during the update") unless defined $id
  ? defined $nid && $nid eq $id && $now eq $bytes : not defined $nid;
rename $new, $file or stop($no);
print "Warden is in ~/.codex/config.toml. Quit Codex and open it again.\n";
`;

const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

/**
 * The command that creates or updates the entry, for zsh and bash. The token is never in the text or in an argument: "read -s" takes
 * it from the terminal without echo, and it goes through a pipe. The parentheses make the shell read the whole text before
 * it asks, so a paste cannot give the next line as the token. Inside them, "set +axv" and "unset" come first: with "set -a" or an
 * exported variable of the same name, perl would get the token in its environment, and with "set -x" the trace would show it.
 * When the input ends before Enter, "read" fails but keeps the part that it got. The command then stops: a part is not the token.
 * tokenFrom: the lines of a command that prints the token instead. The token is then never in a variable.
 */
export function codexCommand(url: string, tokenFrom?: readonly string[]): string {
  const updater = `MCP_URL=${shellQuote(url)} \\\n/usr/bin/perl -e '${UPDATER}'`;
  return tokenFrom ? `${tokenFrom.join("\n")} |\n${updater}`
    : `(set +axv; unset token || exit 1\nprintf 'Paste the Warden token, then press Enter: '\nIFS= read -rs token || {\n  echo; echo 'Nothing changed: press Enter after the token.' >&2; exit 1\n}\necho; printf '%s\\n' "$token" |\n${updater})`;
}

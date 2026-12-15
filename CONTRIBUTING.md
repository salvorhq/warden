# Contributing

Thanks for your interest in Warden. This is an early preview, so open an issue before you start a large change.

## Ground rules

- Never put real private data in the repo. Tests and examples use fictional data only, such as `alex@example.com` and `+44 7700 900000` style numbers.
- Never bind a server to `0.0.0.0`. Bind `127.0.0.1` and the Tailscale address from the config.
- Keep runtime config and secrets in `~/.config/warden/` (mode 0600), never in the repo.
- Do not weaken an approval, a rule check or the live database guard to make a test pass.
- Write docs in short sentences with active voice.

## Checks

```sh
npm ci
npm run typecheck
npm run build
npm test
cargo test --locked --manifest-path reader/Cargo.toml
```

All checks must pass before a pull request is merged.

## License

By contributing, you agree that your contribution is licensed under the Apache License 2.0.

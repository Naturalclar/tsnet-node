# npm/

One package per platform, each holding only the prebuilt `libtailscale` shared library.
`tsnet-node` lists them as optionalDependencies when packed (see `scripts/pack.mjs`), so npm
installs just the one matching the user's OS and CPU. The library files are copied in at pack
time and are not committed.

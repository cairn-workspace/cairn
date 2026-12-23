# Cairn pointer

`cairn.lottie` is the source of the pointer that cua draws for Cairn's desktop sessions. Its shapes start from cua's default cursor theme (MIT, trycua/cua).

After changing it, compile it and put the result, base64 encoded, in `apps/daemon/src/desktop/cairn-pointer-theme.ts`:

```sh
cua-driver cursor-theme build cairn.lottie --output cairn.cua-theme
base64 -i cairn.cua-theme
```

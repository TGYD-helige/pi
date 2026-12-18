# Cua Driver for macOS

The Pi release workflow builds this universal executable from [Cua Driver 0.65.0](https://github.com/trycua/cua/releases/tag/cua-driver-rs-v0.65.0), commit `953083a02ae04b49f05f96cb560363a27669775d`, with Pi's `packages/pi-computer-use/macos/guard.patch` for background button delivery and takeover checks. It uses an ad hoc signature for embedded execution. The upstream app's Developer ID and notarization do not apply to this build.

See LICENSE.md for the upstream MIT license.

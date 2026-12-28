#!/usr/bin/env -S pkgx deno^1 run --allow-read --allow-write

// A pkgx glibc looks for the system's time zone files under its own build
// prefix, so a program sealed against it ran on UTC. Point it back at them.
// Padded with slashes to the same length, since glibc uses the compiled sizes.
//
// Other compiled paths (locales, gconv, ld.so.cache) stay: the host's belong to
// another glibc.

import { Buffer } from "node:buffer"

const [libc] = Deno.args
const before = Buffer.from(await Deno.readFile(libc)).toString("latin1")
const after = before.replace(/(?<=\0)\/[^\0]*?(\/etc\/localtime|\/share\/zoneinfo)(?=\0)/g, (found, tail) => {
  const system = tail == "/etc/localtime" ? tail : "/usr/share/zoneinfo"
  return found.length < system.length ? found : "/".repeat(found.length - system.length) + system
})
await Deno.writeFile(libc, Buffer.from(after, "latin1"))

import { assert, assertEquals, assertNotEquals } from "deno/testing/asserts.ts"

// seals a real program with bklibcvenv, so ELF + glibc hosts only
const ignore = Deno.build.os !== "linux"

const bklibcvenv = new URL("../../libexec/bklibcvenv", import.meta.url).pathname
const ldso = Deno.build.arch === "x86_64" ? "ld-linux-x86-64.so.2" : "ld-linux-aarch64.so.1"
const hostLdso = Deno.build.arch === "x86_64" ? `/lib64/${ldso}` : `/lib/${ldso}`

async function sh(cmd: string, ...args: string[]) {
  const out = await new Deno.Command(cmd, { args, stdout: "piped", stderr: "piped" }).output()
  const stderr = new TextDecoder().decode(out.stderr)
  return { code: out.code, stdout: new TextDecoder().decode(out.stdout), stderr }
}

// not Deno.uid(), CI does not pass --allow-sys
const isRoot = !ignore && (await sh("id", "-u")).stdout === "0\n"

async function must(cmd: string, ...args: string[]) {
  const rv = await sh(cmd, ...args)
  assertEquals(rv.code, 0, `${cmd} ${args.join(" ")}\n${rv.stderr}`)
}

// bin/tool needs a sibling lib found by $ORIGIN, so the loader has to resolve it too.
// The "bundled libc" is a link to the host loader, which finds the host libc.
async function fixture() {
  const root = await Deno.realPath(await Deno.makeTempDir({ prefix: "bkinterp-" }))
  await Deno.mkdir(`${root}/bin`)
  await Deno.mkdir(`${root}/lib/libc`, { recursive: true })
  await Deno.symlink(hostLdso, `${root}/lib/libc/${ldso}`)
  await Deno.writeTextFile(`${root}/greet.c`, `const char *greet(void) { return "ok"; }\n`)
  await Deno.writeTextFile(`${root}/tool.c`, `#include <stdio.h>
const char *greet(void);
int main(int argc, char **argv) { printf("%s %s\\n", greet(), argc > 1 ? argv[1] : ""); return 0; }
`)
  const zig = ["+ziglang.org=0.15.2", "zig", "cc"]
  await must("pkgx", ...zig, "-shared", "-fPIC", "-Wl,-soname,libgreet.so", "-o", `${root}/lib/libgreet.so`, `${root}/greet.c`)
  await must("pkgx", ...zig, "-o", `${root}/bin/tool`, `${root}/tool.c`, `-L${root}/lib`, "-lgreet")
  await must("pkgx", "+nixos.org/patchelf", "patchelf", "--force-rpath", "--set-rpath", "$ORIGIN/../lib", `${root}/bin/tool`)
  await must(bklibcvenv, "seal", root, "libc")
  return root
}

Deno.test({ name: "sealed binary is repointed on first run", ignore, fn: async () => {
  const root = await fixture()
  try {
    const before = await Deno.readFile(`${root}/libexec/tool`)
    const rv = await sh(`${root}/bin/tool`, "arg")
    assertEquals(rv.stdout, "ok arg\n", rv.stderr)
    assertNotEquals(await Deno.readFile(`${root}/libexec/tool`), before)
  } finally {
    await Deno.remove(root, { recursive: true })
  }
}})

// eg. installed by root and first run by someone else. root ignores the mode, so it can't test this
Deno.test({ name: "sealed binary runs from a read-only install", ignore: ignore || isRoot, fn: async () => {
  const root = await fixture()
  try {
    await Deno.chmod(`${root}/libexec/tool`, 0o555)
    const before = await Deno.readFile(`${root}/libexec/tool`)
    const rv = await sh(`${root}/bin/tool`, "arg")
    assert(rv.code === 0, rv.stderr)
    assertEquals(rv.stdout, "ok arg\n")
    assertEquals(await Deno.readFile(`${root}/libexec/tool`), before)
  } finally {
    await Deno.remove(root, { recursive: true })
  }
}})

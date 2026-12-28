import { assert, assertEquals, assertNotEquals } from "deno/testing/asserts.ts"
import { exefiles } from "../bin/fix-elf.ts"
import { Path } from "pkgx"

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
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
const char *greet(void);
int main(int argc, char **argv) {
  if (argc > 1 && !strcmp(argv[1], "self")) {
    char exe[4096] = {0};
    if (readlink("/proc/self/exe", exe, sizeof exe - 1) < 0) return 1;
    if (argc > 2) usleep(atoi(argv[2]) * 1000); // stay running, keeping the file busy
    puts(exe);
    return 0;
  }
  printf("%s %s\\n", greet(), argc > 1 ? argv[1] : "");
  return 0;
}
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

// make -j: a late starter reads the stale interp, but by the time it opens the
// file for writing an earlier one has repointed it and is running it. strace
// delays that open to force the order. it must not fall back to the loader
Deno.test({ name: "a starter that loses the repoint race execs the binary itself", ignore, fn: async () => {
  const root = await fixture()
  const log = `${root}/strace.log`
  try {
    await must("pkgx", "+strace.io", "strace", "-V")
    const late = sh("pkgx", "+strace.io", "strace", "-o", log, "-P", `${root}/libexec/tool`,
      "-e", "trace=openat", "-e", "inject=openat:delay_enter=3000000:when=2", `${root}/bin/tool`, "self")
    await new Promise((resolve) => setTimeout(resolve, 1000))
    const early = sh(`${root}/bin/tool`, "self", "5000")
    for (const rv of await Promise.all([late, early])) {
      assertEquals(rv.stdout, `${root}/libexec/tool\n`, rv.stderr)
    }
    // or the order above never happened and this proved nothing
    assert((await Deno.readTextFile(log)).includes("ETXTBSY"))
  } finally {
    await Deno.remove(root, { recursive: true })
  }
}})

// eg. `ln -s .../bin/clang ~/bin/cc`: the link's name is not in libexec/
Deno.test({ name: "sealed binary runs through a user's own symlink", ignore, fn: async () => {
  const root = await fixture()
  try {
    await Deno.mkdir(`${root}/elsewhere`)
    await Deno.symlink(`${root}/bin/tool`, `${root}/elsewhere/mine`)
    // and a relative link to that link
    await Deno.symlink("mine", `${root}/elsewhere/ours`)
    for (const name of ["mine", "ours"]) {
      const rv = await sh(`${root}/elsewhere/${name}`, "arg")
      assertEquals(rv.stdout, "ok arg\n", `${name}: exit ${rv.code} ${rv.stderr}`)
    }
  } finally {
    await Deno.remove(root, { recursive: true })
  }
}})

// fix-elf runs after the recipe: an rpath on the bundled loader segfaults it
Deno.test({ name: "rpath fixes leave a bundled libc alone", ignore, fn: async () => {
  const root = await Deno.realPath(await Deno.makeTempDir({ prefix: "bkinterp-" }))
  try {
    await Deno.mkdir(`${root}/lib/libc`, { recursive: true })
    await Deno.mkdir(`${root}/libexec`)
    for (const file of ["lib/libc/libc.so.6", `lib/libc/${ldso}`, "lib/libfoo.so", "libexec/bkinterp"]) {
      await Deno.copyFile(hostLdso, `${root}/${file}`)
    }
    const found: string[] = []
    for await (const [path] of exefiles(new Path(root))) found.push(path.string)
    assertEquals(found, [`${root}/lib/libfoo.so`])
  } finally {
    await Deno.remove(root, { recursive: true })
  }
}})

// a pkgx glibc has the time zone paths of its build prefix compiled in
Deno.test({ name: "sealed binary reads the system's time zones", ignore, fn: async () => {
  const root = await Deno.realPath(await Deno.makeTempDir({ prefix: "bkinterp-" }))
  try {
    await Deno.mkdir(`${root}/bin`)
    await Deno.mkdir(`${root}/lib/libc`, { recursive: true })
    await must("pkgx", "+gnu.org/glibc", "true")
    const pkgx = Deno.env.get("PKGX_DIR") ?? `${Deno.env.get("HOME")}/.pkgx`
    await must("sh", "-c", `cp -a "$0"/gnu.org/glibc/v2/lib/glibc-*/*.so* "$1"`, pkgx, `${root}/lib/libc`)
    await Deno.writeTextFile(`${root}/tool.c`, `#include <stdio.h>
#include <time.h>
int main(void) {
  time_t epoch = 0;
  char zone[8];
  strftime(zone, sizeof zone, "%z", localtime(&epoch));
  puts(zone);
  return 0;
}
`)
    await must("pkgx", "+ziglang.org=0.15.2", "zig", "cc", "-o", `${root}/bin/tool`, `${root}/tool.c`)
    await must(bklibcvenv, "seal", root, "libc")

    const rv = await sh("env", "TZ=Europe/Berlin", `${root}/bin/tool`)
    assertEquals(rv.stdout, "+0100\n", rv.stderr)

    // the host's /etc/localtime is usually UTC here, so look at the path itself
    const libc = new TextDecoder().decode(await Deno.readFile(`${root}/lib/libc/libc.so.6`))
    assert(/\0\/+etc\/localtime\0/.test(libc))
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

// bkinterp — static load-time PT_INTERP fixup for bklibcvenv-sealed bins.
// bin/<cmd> -> ../libexec/bkinterp. Locate self via /proc/self/exe, command
// via argv[0]; ensure libexec/<cmd>'s PT_INTERP == prefix/lib/<libc>/<ldso>,
// re-poking only when stale (survives relocation), then exec it directly so
// /proc/self/exe is the real binary. No deps beyond a static musl libc.
//
// Concurrency: under `make -jN` the same wrapped binary is invoked many times
// at once. We must NOT hold a writable fd on the target while other processes
// execve it, or the kernel returns ETXTBSY. So the check is read-only, the
// target is opened writable ONLY when a poke is actually required (first run /
// after a move), and execve is retried on ETXTBSY to cover the brief window
// where another process is mid-poke.
const std = @import("std");
const posix = std.posix;

fn dirname(p: []const u8) []const u8 {
    return std.fs.path.dirname(p) orelse ".";
}

fn poke(a: std.mem.Allocator, target: []const u8, interp: []const u8, ioff: u64, isz: u64) bool {
    if (interp.len + 1 > isz) return false;
    const buf = a.alloc(u8, isz) catch return false;
    @memset(buf, 0);
    @memcpy(buf[0..interp.len], interp);
    const f = std.fs.cwd().openFile(target, .{ .mode = .read_write }) catch return false;
    defer f.close();
    f.pwriteAll(buf, ioff) catch return false;
    return true;
}

fn holds(a: std.mem.Allocator, target: []const u8, interp: []const u8, ioff: u64) bool {
    const buf = a.alloc(u8, interp.len + 1) catch return false;
    const f = std.fs.cwd().openFile(target, .{}) catch return false;
    defer f.close();
    const n = f.preadAll(buf, ioff) catch return false;
    return n == buf.len and std.mem.eql(u8, buf[0..interp.len], interp) and buf[interp.len] == 0;
}

// path's basename, if libexec/ holds a program by that name
fn sealed(a: std.mem.Allocator, prefix: []const u8, path: []const u8) ?[]const u8 {
    const name = std.fs.path.basename(path);
    if (std.mem.eql(u8, name, "bkinterp")) return null; // would exec ourselves
    const target = std.fs.path.join(a, &.{ prefix, "libexec", name }) catch return null;
    std.fs.cwd().access(target, .{}) catch return null;
    return name;
}

// which program was meant: argv[0] normally, else follow the symlinks we were
// exec'd through, so that a user's own `cc -> .../bin/clang` works
fn program(a: std.mem.Allocator, prefix: []const u8, arg0: []const u8) ?[]const u8 {
    if (sealed(a, prefix, arg0)) |name| return name;
    const execfn = std.os.linux.getauxval(std.elf.AT_EXECFN);
    if (execfn == 0) return null;
    var path: []const u8 = std.mem.span(@as([*:0]const u8, @ptrFromInt(execfn)));
    var buf: [std.fs.max_path_bytes]u8 = undefined;
    for (0..40) |_| {
        if (sealed(a, prefix, path)) |name| return name;
        const link = std.fs.cwd().readLink(path, &buf) catch return null;
        // join, not resolve: ".." must be left for the kernel to interpret
        path = (if (std.fs.path.isAbsolute(link))
            a.dupe(u8, link)
        else
            std.fs.path.join(a, &.{ dirname(path), link })) catch return null;
    }
    return null;
}

pub fn main() u8 {
    var gpa = std.heap.GeneralPurposeAllocator(.{}){};
    const a = gpa.allocator();

    var selfbuf: [std.fs.max_path_bytes]u8 = undefined;
    const self = std.fs.selfExePath(&selfbuf) catch return 127;
    const prefix = dirname(dirname(self)); // .../libexec/bkinterp -> prefix

    const argv = std.os.argv;
    const arg0 = std.mem.span(argv[0]);
    const cmd = program(a, prefix, arg0) orelse {
        std.debug.print("bkinterp: nothing in {s}/libexec for {s}\n", .{ prefix, arg0 });
        return 127;
    };

    const target = std.fmt.allocPrintSentinel(a, "{s}/libexec/{s}", .{ prefix, cmd }, 0) catch return 127;

    // --- read PT_INTERP (READ-ONLY: holding a writable fd here would race
    //     concurrent execve()s of the same file → ETXTBSY under make -jN) ---
    var ioff: u64 = 0;
    var isz: u64 = 0;
    var cur_raw: []u8 = &.{};
    {
        const f = std.fs.cwd().openFile(target, .{}) catch return 126;
        defer f.close();
        var hdr: [64]u8 = undefined;
        _ = f.preadAll(&hdr, 0) catch return 126;
        const phoff = std.mem.readInt(u64, hdr[0x20..0x28], .little);
        const phentsize = std.mem.readInt(u16, hdr[0x36..0x38], .little);
        const phnum = std.mem.readInt(u16, hdr[0x38..0x3a], .little);

        var i: u16 = 0;
        while (i < phnum) : (i += 1) {
            var ph: [56]u8 = undefined;
            _ = f.preadAll(&ph, phoff + @as(u64, i) * phentsize) catch return 126;
            if (std.mem.readInt(u32, ph[0..4], .little) == 3) { // PT_INTERP
                ioff = std.mem.readInt(u64, ph[8..16], .little);
                isz = std.mem.readInt(u64, ph[0x20..0x28], .little);
                break;
            }
        }
        if (isz == 0) return 126;
        cur_raw = a.alloc(u8, isz) catch return 127;
        _ = f.preadAll(cur_raw, ioff) catch return 126;
    } // read-only fd closed before any poke / exec

    const cur = std.mem.sliceTo(cur_raw, 0);
    const ldso = std.fs.path.basename(cur);

    // --- find prefix/lib/*/<ldso> ---
    const libdir = std.fmt.allocPrint(a, "{s}/lib", .{prefix}) catch return 127;
    var want: ?[:0]u8 = null;
    {
        var dir = std.fs.openDirAbsolute(libdir, .{ .iterate = true }) catch return 126;
        defer dir.close();
        var it = dir.iterate();
        while (it.next() catch null) |ent| {
            if (ent.kind != .directory) continue;
            const cand = std.fmt.allocPrintSentinel(a, "{s}/{s}/{s}", .{ libdir, ent.name, ldso }, 0) catch continue;
            std.fs.accessAbsolute(cand, .{}) catch continue;
            want = cand;
            break;
        }
    }

    // --- poke ONLY if stale: writable fd is opened and closed immediately, so
    //     the ETXTBSY window is limited to the rare first-run / post-move case ---
    if (want) |w| {
        // a failed poke may only mean that a concurrent first run beat us to it
        // and is already executing the file (ETXTBSY), so look again
        if (!std.mem.eql(u8, cur, w) and !poke(a, target, w, ioff, isz) and !holds(a, target, w, ioff)) {
            // can't write, eg. installed by root and first run by a user: run
            // through the loader instead. /proc/self/exe is then the loader, so
            // self-locating programs may misbehave, but the stale interp never runs.
            const av = a.allocSentinel(?[*:0]const u8, argv.len + 1, null) catch return 127;
            av[0] = w.ptr;
            av[1] = target.ptr;
            for (argv[1..], av[2..]) |src, *dst| dst.* = src;
            const e = posix.execveZ(w.ptr, av.ptr, @ptrCast(std.os.environ.ptr));
            std.debug.print("bkinterp: execve {s}: {}\n", .{ w, e });
            return 127;
        }
    }

    // --- exec, retrying on ETXTBSY: another process may briefly hold the target
    //     writable while poking it on first run. execveZ returns its error set
    //     only on failure (it is noreturn on success). ---
    var tries: usize = 0;
    while (true) {
        const e = posix.execveZ(target, @ptrCast(argv.ptr), @ptrCast(std.os.environ.ptr));
        if (e == error.FileBusy and tries < 100) {
            tries += 1;
            std.Thread.sleep(std.time.ns_per_ms);
            continue;
        }
        std.debug.print("bkinterp: execve {s}: {}\n", .{ target, e });
        return 127;
    }
}

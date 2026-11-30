// The host end of the guest's stdout and stderr in Node (docs/design/wine-unix.md,
// section 8, "stdio, as FIFOs": writes reach the host synchronously).
//
// A native Wine process writes its stdout with a blocking write() that waits
// while the pipe is full (NtWriteFile's loop, dlls/ntdll/unix/file.c
// L6372-6385, on the inherited fd). Node's process.stdout.write queues
// instead when the fd can't take more, and only its event loop drains the
// queue. While translated code runs, the event loop doesn't: a guest thread
// that writes without ever waiting (kernel32's sync test, a thread that fails
// a check in a loop) grew run-wine by about 65 MB/s until the kernel killed
// it. So the guest's bytes go to the fd with writeSync, and a full
// non-blocking fd is retried after a 1 ms pause: the writer waits for the
// reader, as natively.
import { writeSync } from 'node:fs';

const pause = new Int32Array(new SharedArrayBuffer(4));

/** Writes all of `bytes` (a Uint8Array) to `fd`, waiting while the fd is full. */
export function writeAllSync(fd, bytes) {
  let done = 0;
  while (done < bytes.length) {
    try {
      done += writeSync(fd, bytes, done, bytes.length - done);
    } catch (e) {
      if (e.code !== 'EAGAIN') throw e;
      Atomics.wait(pause, 0, 0, 1);
    }
  }
}

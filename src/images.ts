// Images attached to a prompt. Messages carry file paths; the bytes are read
// when a request is built, so sessions stay small.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { configDir } from './session.ts';

const MAX_BYTES = 5 * 1024 * 1024; // the lowest limit among the providers

/** By content, not extension: APIs reject an image whose type is wrong. */
export function imageType(file: string): string | undefined {
  let head: Buffer;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      head = Buffer.alloc(12);
      fs.readSync(fd, head, 0, 12, 0);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return undefined;
  }
  if (head.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) return 'image/png';
  if (head.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'image/jpeg';
  if (head.toString('latin1', 0, 4) === 'GIF8') return 'image/gif';
  if (head.toString('latin1', 0, 4) === 'RIFF' && head.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return undefined;
}

export const imageTooLarge = (file: string): boolean => fs.statSync(file).size > MAX_BYTES;

/** Files deleted since they were attached are left out. */
export function loadImages(files: string[] = []): Array<{ type: string; data: string }> {
  return files.flatMap((file) => {
    const type = imageType(file);
    return type ? [{ type, data: fs.readFileSync(file).toString('base64') }] : [];
  });
}

/** Saves the image on the clipboard as a PNG; undefined when there is none. */
export async function clipboardImage(): Promise<string | undefined> {
  const dir = path.join(configDir(), 'images');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${Date.now().toString(36)}.png`);
  const run = (command: string, args: string[]) =>
    new Promise<Buffer>((resolve) => {
      execFile(
        command,
        args,
        { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024, timeout: 10_000, windowsHide: true, env: { ...process.env, ARDAN_IMAGE_FILE: file } },
        (error, stdout) => resolve(error ? Buffer.alloc(0) : stdout),
      );
    });
  if (process.platform === 'win32') {
    await run('powershell.exe', ['-NoProfile', '-STA', '-Command',
      '$image = Get-Clipboard -Format Image; if ($image) { $image.Save($env:ARDAN_IMAGE_FILE, [System.Drawing.Imaging.ImageFormat]::Png) }']);
  } else if (process.platform === 'darwin') {
    await run('osascript', ['-e', 'set png to (the clipboard as «class PNGf»)',
      '-e', 'set out to open for access POSIX file (system attribute "ARDAN_IMAGE_FILE") with write permission',
      '-e', 'write png to out', '-e', 'close access out']);
  } else {
    let png = await run('wl-paste', ['--type', 'image/png']);
    if (!png.length) png = await run('xclip', ['-selection', 'clipboard', '-t', 'image/png', '-o']);
    if (png.length) fs.writeFileSync(file, png, { mode: 0o600 });
  }
  return imageType(file) ? file : undefined;
}

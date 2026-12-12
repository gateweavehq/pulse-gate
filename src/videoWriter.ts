import { closeSync, constants, fstatSync, lstatSync, openSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";

export function createVideoWriter(noFollow = process.platform === "win32" ? 0 : constants.O_NOFOLLOW || 0) {
  const videos = new Map<string, { dev: bigint; ino: bigint }>();
  return (dir: string, bytes: Uint8Array) => {
    const file = path.join(dir, "video.webm");
    const created = videos.get(file);
    if (created && !noFollow && (lstatSync(file).isSymbolicLink() || realpathSync(file) !== file)) return;
    const fd = openSync(file, created ? constants.O_APPEND | constants.O_WRONLY | noFollow : "wx");
    try {
      const { dev, ino } = fstatSync(fd, { bigint: true });
      // Verify the opened file too, in case the path changed after the link check.
      if (created && (created.dev !== dev || created.ino !== ino)) return;
      writeFileSync(fd, bytes);
      if (!created) videos.set(file, { dev, ino });
    } finally {
      closeSync(fd);
    }
  };
}

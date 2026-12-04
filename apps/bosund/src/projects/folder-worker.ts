import { closeSync, constants, fstatSync, opendirSync, openSync, readSync, realpathSync } from "node:fs";
import { probeTerminalDirectorySync, terminalDirectoryName } from "../terminal/cwd.ts";
import type { FolderMarker, FolderProbeJob, MarkerProbe } from "./folder-probe.ts";
import { validateProjectPath } from "./validate.ts";

function inspectMarker({ directory, marker, expected, registeredRoot }: FolderMarker): MarkerProbe {
  try {
    if ((registeredRoot && realpathSync(registeredRoot) !== registeredRoot) || realpathSync(directory) !== directory) return false;
    const fd = openSync(marker, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      const size = Buffer.byteLength(expected);
      if (!stat.isFile() || stat.size !== size) return false;
      const data = Buffer.alloc(size + 1);
      const bytes = readSync(fd, data);
      return bytes === size && data.toString("utf8", 0, bytes) === expected;
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP" ? false : "folder_access";
  }
}

function inspect(job: FolderProbeJob) {
  switch (job.kind) {
    case "directory": return probeTerminalDirectorySync(job.path);
    case "marker": return inspectMarker(job);
    case "project-path": return validateProjectPath(job.path, { env: { HOME: job.home, BOSUN_HOME: job.state } });
    case "canonical-path": {
      try { return realpathSync(job.path); } catch { return null; }
    }
    case "empty-directory": {
      try {
        if (!terminalDirectoryName(job.path)) return null;
        const dir = opendirSync(job.path);
        try { return dir.readSync() === null; } finally { dir.closeSync(); }
      } catch { return null; }
    }
  }
}

self.addEventListener("message", ({ data: job }: MessageEvent<FolderProbeJob>) => {
  self.postMessage(inspect(job));
}, { once: true });

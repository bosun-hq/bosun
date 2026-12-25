import { useCallback, useEffect, useRef, useState } from "react";
import { fileListErrorMessage, sanitizeFileTree, type ConnectionState, type FileNode } from "@bosun/client-core";

/** Where a list of the project's files comes from: a composer's `@` menu, or 文件 in the right panel. */
export interface ProjectFiles {
  /** Another scope is another list. */
  scope: string;
  machineName: string;
  machineOnline: boolean;
  connection: ConnectionState;
  list: (path?: string) => Promise<FileNode[]>;
  /** What the files are for, in the words of an error: "引用" unless it says otherwise. */
  verb?: string;
}

type ListError = { message: string; retryable: boolean };

interface Loaded {
  status: "idle" | "loading" | "loaded" | "error";
  tree: FileNode[];
  /** Directories that the first list cut short, read on their own. */
  subtrees: ReadonlyMap<string, FileNode[]>;
  error?: ListError;
  subtree?: { dir: string; error?: ListError };
}

const IDLE: Loaded = { status: "idle", tree: [], subtrees: new Map() };
/** A quick answer shows no loading state at all. */
const LOADING_DELAY_MS = 300;
const SLOW_LOADING_MS = 10_000;

/** Reads the project's files once they are wanted, and keeps them until the scope changes. */
export function useProjectFiles(files: ProjectFiles | undefined, wanted: boolean, directory: string | null) {
  const [state, setState] = useState<Loaded>(IDLE);
  const [waited, setWaited] = useState<"" | "long" | "slow">("");
  const scope = files?.scope;
  const latest = useRef(files);
  latest.current = files;
  /** Answers to an older request are dropped. */
  const request = useRef(0);

  useEffect(() => {
    request.current++;
    setState(IDLE);
  }, [scope]);

  const failure = (error: unknown): ListError => {
    const { machineName = "", machineOnline = true, connection = "connected", verb } = latest.current ?? {};
    return fileListErrorMessage(error, { machineName, machineOnline, connection, ...(verb ? { verb } : {}) });
  };

  const load = useCallback(() => {
    const source = latest.current;
    if (!source) return;
    const id = ++request.current;
    setState({ ...IDLE, status: "loading" });
    source.list().then(
      nodes => request.current === id && setState({ status: "loaded", tree: sanitizeFileTree(nodes), subtrees: new Map() }),
      (error: unknown) => request.current === id && setState({ ...IDLE, status: "error", error: failure(error) }),
    );
  }, []);

  const loadDirectory = useCallback((dir: string) => {
    const source = latest.current;
    if (!source) return;
    const id = request.current;
    setState(prev => ({ ...prev, subtree: { dir } }));
    const settle = (change: (prev: Loaded) => Loaded) => request.current === id && setState(change);
    source.list(dir).then(
      nodes =>
        settle(({ subtree, ...prev }) => ({
          ...prev,
          subtrees: new Map(prev.subtrees).set(dir, sanitizeFileTree(nodes)),
          ...(subtree && subtree.dir !== dir ? { subtree } : {}),
        })),
      (error: unknown) => settle(prev => (prev.subtree?.dir === dir ? { ...prev, subtree: { dir, error: failure(error) } } : prev)),
    );
  }, []);

  useEffect(() => {
    if (wanted && state.status === "idle") load();
  }, [wanted, state.status, load]);

  useEffect(() => {
    if (directory && state.status === "loaded" && state.subtree?.dir !== directory) loadDirectory(directory);
  }, [directory, state.status, state.subtree?.dir, loadDirectory]);

  // A list that failed because the machine was away is read again when it is back.
  const reachable = Boolean(files?.machineOnline && files.connection === "connected");
  const wasReachable = useRef(reachable);
  useEffect(() => {
    if (reachable && !wasReachable.current && state.status === "error" && state.error?.retryable) setState(IDLE);
    wasReachable.current = reachable;
  }, [reachable, state]);

  const loading = state.status === "loading";
  useEffect(() => {
    if (!loading) return;
    const long = setTimeout(() => setWaited("long"), LOADING_DELAY_MS);
    const slow = setTimeout(() => setWaited("slow"), SLOW_LOADING_MS);
    return () => {
      clearTimeout(long);
      clearTimeout(slow);
      setWaited("");
    };
  }, [loading]);

  return { ...state, waited, retry: load, retryDirectory: loadDirectory };
}

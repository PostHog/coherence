/**
 * Command IO shared by CLI verbs: cwd, stdout/stderr sinks, optional fixed clock,
 * and optional record vetting hook so commands run identically in tests and the CLI.
 */
export interface Io {
  cwd: string;
  out: (line: string) => void;
  err: (line: string) => void;
  now?: () => Date;
  /** What stands against a record before it is written; see Context.vet. */
  vet?: (record: object) => string[];
}

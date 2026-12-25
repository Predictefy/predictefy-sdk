// The seam every command-family module registers against. cli.ts builds this ONCE
// (one lazy client, one envelope capture, one --json/--venue reader) so a family file
// never re-derives auth, transport, or output rules.
import type { Command } from 'commander';
import type { Predictefy } from '@predictefy/sdk';
import { UsageError } from '../args.js';

export interface CommandContext {
  /** Root program: families attach their top-level command here. */
  program: Command;
  /** Lazily constructed, memoized SDK client. */
  client: () => Promise<Predictefy>;
  /** Run one API call and print it — the API envelope verbatim under --json. */
  remote: (
    command: Command,
    call: () => Promise<unknown>,
    formatter?: (value: unknown) => string,
  ) => Promise<void>;
  /** The effective `--venue` for this command ('router' when unset). */
  venue: (command: Command) => string;
  /** Reject --json for composite/local commands that have no single envelope. */
  noJson: (command: Command, name: string) => void;
  /** Reject a concrete --venue on a command that cannot apply it. */
  noVenueFilter: (command: Command, name: string, hint?: string) => void;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  /** Set the exit code of a command that prints its own report instead of throwing. */
  setExitCode: (code: number) => void;
  env: NodeJS.ProcessEnv;
  home: string;
  /** Abort signal for long-lived commands (tests inject; otherwise SIGINT-backed). */
  signal?: AbortSignal;
}

/** Venue-scoped families (accounts, funding, exec) address ONE venue: the 'router'
 *  default is a catalog aggregate, never an account or execution route. */
export function requiredVenue(context: CommandContext, command: Command, name: string): string {
  const selected = context.venue(command);
  if (!selected || selected === 'router') {
    throw new UsageError(`${name} requires an explicit --venue <slug>`);
  }
  return selected;
}

/** Drop undefined entries so an omitted flag never becomes an explicit `?x=undefined`. */
export function defined<T extends Record<string, unknown>>(value: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(value).filter(([, item]) => item !== undefined),
  ) as Partial<T>;
}

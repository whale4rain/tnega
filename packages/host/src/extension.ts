import type { IncomingMessage } from 'node:http'
import type { Context } from '@tnega/core'
import type { ProjectExtension, ProjectHost } from '@tnega/project-host'

/**
 * What the server hands each of its extensions: an add-on built outside this
 * repository (Virga's super-agent is one) mounts on the server's root scope
 * with these, instead of the server knowing the add-on.
 */
export interface ServerExtensionHost {
  /** The Postgres the Sessions live in; absent when they are files on this machine. */
  databaseUrl?: string
  /** People sign in (`tnega server start`); false in local mode. */
  signIn: boolean
  /** The Project host of a folder: the same one the HTTP routes use. */
  projectHost(workspace: string): Promise<ProjectHost>
  /** The signed-in person behind a request and the folder their work lives in; absent signed out or without sign-in. */
  member(req: IncomingMessage): { accountId: string; login: string; workspace: string } | undefined
  /** A secret remembered in a folder (Settings → Secrets), read when asked so a key saved later counts. */
  secret(workspace: string, name: string): Promise<string | undefined>
  /** A server setting: the process environment, then `server.env` when the CLI started the server. */
  setting(name: string): string | undefined
  /**
   * Plugins every Project scope mounts from now on. Call it before anything
   * can make a Project host (an extension's own effects after a restart may).
   */
  addProjectExtensions(extensions: readonly ProjectExtension[]): void
}

/**
 * A plugin the server mounts on its root scope after sign-in, state and the
 * control loop, and before the Project routes. Its registrations belong to
 * its own Fiber and go when the server closes.
 */
export interface ServerExtension {
  name: string
  apply(ctx: Context, host: ServerExtensionHost): void | Promise<void>
}

import type { IncomingMessage } from 'node:http'
import type { Context } from '@tnega/core'
import type { ProjectExtension, ProjectHost } from '@tnega/project-host'

/**
 * What the server hands each of its extensions: an add-on built outside this
 * repository (Virga's super-agent is one) mounts on the server's root scope
 * with these, instead of the server knowing the add-on.
 *
 * An extension runs in the server's process and is trusted like the server:
 * it may read any folder's remembered secrets. It never sees the keys to the
 * database or to the sealed secrets through {@link ServerExtensionHost.setting}.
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
  /**
   * Remembers a secret in a folder, as Settings → Secrets would: a key a
   * person typed into the extension's own setup form. Commands in that folder
   * see it from their next start; the name follows the usual secret rules.
   */
  rememberSecret(workspace: string, name: string, value: string): Promise<void>
  /** Forgets a remembered secret; resolves whether there was one. */
  forgetSecret(workspace: string, name: string): Promise<boolean>
  /**
   * A server setting: with `startWebServer({ settings })` (the CLI passes
   * `server.env` with the environment on top) only those, else the process
   * environment. Blank is absent.
   */
  setting(name: string): string | undefined
  /**
   * Plugins every Project scope mounts from now on. Call it before anything
   * can make a Project host (an extension's own effects after a restart may),
   * inside `ctx.fiber.effect` so the extension's dispose takes them back.
   * Project hosts made before that keep theirs until they unmount.
   */
  addProjectExtensions(extensions: readonly ProjectExtension[]): () => void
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

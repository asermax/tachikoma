import type {
  ExtensionContext,
  ExtensionFactory,
  ExtensionHandler,
} from "@earendil-works/pi-coding-agent";

/**
 * What an extension reports through `ctx.ui.notify`, routed to Tachikoma.
 *
 * A session that binds extensions without a `uiContext` gets pi's no-op UI: `notify` does nothing
 * and `ctx.hasUI()` stays false. Tachikoma binds none on purpose, so a headless session never
 * starts an interactive flow, but whatever an extension reports only there is dropped — and
 * `builtin:mcp` announces a failed connection or a missing sign-in only that way. A factory wrapped
 * with {@link withNotificationSink} hands the handlers it registers a `ctx` whose `ui.notify` also
 * reports to a sink; every other member of `ctx` and `ctx.ui` stays pi's own.
 */

/** The severities pi's `notify` takes. */
export type NotificationType = NonNullable<Parameters<ExtensionContext["ui"]["notify"]>[1]>;

/** Receives a notification; `type` is pi's severity, `info` when pi was given none. */
export type NotificationSink = (message: string, type: NotificationType) => void;

/** The logger method a notification of `type` belongs to. */
export const notificationLevel = (type: NotificationType): "info" | "warn" | "error" =>
  type === "error" ? "error" : type === "warning" ? "warn" : "info";

/**
 * The servers a pi MCP report names as waiting for a sign-in: one per `  <name>: needs sign-in`
 * line. A server that failed to connect reads `  <name>: failed: …` and is not named.
 */
export const serversNeedingSignIn = (report: string): string[] =>
  [...report.matchAll(/^ {2}(.+): needs sign-in$/gm)].flatMap((match) => match[1] ?? []);

/**
 * `target` with one member replaced: reading `member` yields `replace` applied to what `target`
 * holds there, each time it is read; every other member is read through.
 */
const withMember = <T extends object, K extends keyof T>(
  target: T,
  member: K,
  replace: (original: T[K]) => unknown,
): T =>
  new Proxy(target, {
    get: (original, property) =>
      property === member ? replace(original[member]) : Reflect.get(original, property),
  });

/** `ctx`, with a `ui.notify` that reports to `notify` as well as to pi. */
const notifying = (ctx: ExtensionContext, notify: NotificationSink): ExtensionContext =>
  withMember(ctx, "ui", (ui) =>
    withMember(ui, "notify", (piNotify) => (message: string, type?: NotificationType) => {
      piNotify(message, type);
      notify(message, type ?? "info");
    }),
  );

/** A handler as each of `on`'s overloads passes it: the event, then its `ctx`. */
type AnyHandler = ExtensionHandler<never>;

/**
 * `factory`, with every handler it registers through `pi.on(...)` seeing a `ctx` whose
 * `ui.notify` reports to `notify`. Handlers the factory hands to `registerCommand` or
 * `registerTool` get their `ctx` from pi's runner and are not wrapped.
 */
export const withNotificationSink =
  (factory: ExtensionFactory, notify: NotificationSink): ExtensionFactory =>
  (pi) =>
    factory(
      withMember(pi, "on", () => (event: string, handler: AnyHandler) => {
        // `on` is overloaded per event, and `never` is the one type every overload accepts.
        return pi.on(
          event as never,
          ((received: never, ctx: ExtensionContext) =>
            handler(received, notifying(ctx, notify))) as never,
        );
      }),
    );

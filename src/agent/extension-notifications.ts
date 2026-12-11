import type { ExtensionContext, ExtensionFactory } from "@earendil-works/pi-coding-agent";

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
export type NotificationType = "info" | "warning" | "error";

/** Receives a notification; `type` is what pi was given, `info` when it was omitted. */
export type NotificationSink = (message: string, type?: NotificationType) => void;

/** The logger method a notification of `type` belongs to. */
export const notificationLevel = (type: NotificationType): "info" | "warn" | "error" =>
  type === "error" ? "error" : type === "warning" ? "warn" : "info";

/**
 * The servers a pi MCP report names as waiting for a sign-in: one per `  <name>: needs sign-in`
 * line. A server that failed to connect reads `  <name>: failed: …` and is not named.
 */
export const serversNeedingSignIn = (report: string): string[] =>
  [...report.matchAll(/^ {2}(.+): needs sign-in$/gm)].flatMap((match) => match[1] ?? []);

/** `ctx`, with a `ui.notify` that reports to `notify` as well as to pi. */
const notifying = (ctx: ExtensionContext, notify: NotificationSink): ExtensionContext =>
  new Proxy(ctx, {
    get(target, property) {
      if (property !== "ui") return Reflect.get(target, property);
      const ui = target.ui;
      return new Proxy(ui, {
        get: (original, member) =>
          member === "notify"
            ? (message: string, type?: NotificationType) => {
                original.notify(message, type);
                notify(message, type);
              }
            : Reflect.get(original, member),
      });
    },
  });

/** A handler as each of `on`'s overloads passes it: the event, then its `ctx`. */
type AnyHandler = (event: never, ctx: ExtensionContext) => unknown;

/**
 * `factory`, with every handler it registers through `pi.on(...)` seeing a `ctx` whose
 * `ui.notify` reports to `notify`. Handlers the factory hands to `registerCommand` or
 * `registerTool` get their `ctx` from pi's runner and are not wrapped.
 */
export const withNotificationSink =
  (factory: ExtensionFactory, notify: NotificationSink): ExtensionFactory =>
  (pi) =>
    factory(
      new Proxy(pi, {
        get(target, property, receiver) {
          if (property !== "on") return Reflect.get(target, property, receiver);
          // `on` is overloaded per event, and `never` is the one type every overload accepts.
          return (event: string, handler: AnyHandler) =>
            target.on(
              event as never,
              ((received: never, ctx: ExtensionContext) =>
                handler(received, notifying(ctx, notify))) as never,
            );
        },
      }),
    );

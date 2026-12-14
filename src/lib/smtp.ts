/**
 * A small SMTP sender for mail that stays inside our own domain.
 *
 * Why this exists: our inbox is hosted by Hostinger, and Hostinger refuses
 * mail from SendGrid's shared sending servers whenever a blocklist lists them
 * ("550 5.7.1 ... client block"). Students still got their emails, but alerts
 * addressed to our own address bounced, and SendGrid then stopped trying that
 * address at all.
 *
 * Mail addressed to our own domain goes out through our own Hostinger mailbox
 * instead, which Hostinger never blocks. Everyone else is still emailed
 * through SendGrid, exactly as before.
 *
 * No dependencies (node:tls only): just enough SMTP for one authenticated
 * send over implicit TLS (port 465).
 *
 * Settings (Railway variables):
 *   SMTP_USER      the mailbox, e.g. hello@vettechstudybuddy.com  (required)
 *   SMTP_PASSWORD  that mailbox's password                         (required)
 *   SMTP_HOST      default smtp.hostinger.com
 *   SMTP_PORT      default 465
 *   SMTP_INTERNAL_DOMAIN  which addresses count as ours; default: the mailbox's domain
 * With SMTP_USER or SMTP_PASSWORD missing, nothing changes: all mail uses SendGrid.
 */

import * as tls from "node:tls";
import { randomUUID } from "node:crypto";

export interface SmtpConfig {
  host: string;
  port: number;
  user: string;
  pass: string;
  internalDomain: string;
}

export function smtpConfigFromEnv(env: NodeJS.ProcessEnv = process.env): SmtpConfig | null {
  const user = env.SMTP_USER?.trim();
  const pass = env.SMTP_PASSWORD;
  if (!user || !pass) return null;
  return {
    host: env.SMTP_HOST?.trim() || "smtp.hostinger.com",
    port: Number(env.SMTP_PORT) || 465,
    user,
    pass,
    internalDomain: (env.SMTP_INTERNAL_DOMAIN?.trim() || user.split("@")[1] || "").toLowerCase(),
  };
}

export interface SmtpMessage {
  /** Envelope recipients: who actually receives it. */
  recipients: string[];
  /** What the To: header shows. Defaults to the recipients. */
  toHeader?: string;
  fromName?: string;
  subject: string;
  html: string;
  text?: string;
  replyTo?: string;
}

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
const wrap76 = (s: string) => s.replace(/.{1,76}/g, "$&\r\n").trimEnd();
const headerWord = (s: string) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${b64(s)}?=`);
const noNewlines = (s: string) => s.replace(/[\r\n]+/g, " ").trim();

export function buildMessage(from: string, msg: SmtpMessage): string {
  const boundary = `hr-${randomUUID()}`;
  const domain = from.split("@")[1] || "localhost";
  const fromHeader = msg.fromName ? `${headerWord(noNewlines(msg.fromName))} <${from}>` : from;
  const headers = [
    `From: ${fromHeader}`,
    `To: ${noNewlines(msg.toHeader ?? msg.recipients.join(", "))}`,
    ...(msg.replyTo ? [`Reply-To: ${noNewlines(msg.replyTo)}`] : []),
    `Subject: ${headerWord(noNewlines(msg.subject))}`,
    `Date: ${new Date().toUTCString().replace("GMT", "+0000")}`,
    `Message-ID: <${randomUUID()}@${domain}>`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
  ];
  const part = (type: string, body: string) =>
    [`--${boundary}`, `Content-Type: ${type}; charset=UTF-8`, "Content-Transfer-Encoding: base64", "", wrap76(b64(body))].join("\r\n");
  const parts = [...(msg.text ? [part("text/plain", msg.text)] : []), part("text/html", msg.html)];
  return [...headers, "", ...parts, `--${boundary}--`, ""].join("\r\n");
}

/** Sends one message. Resolves with the server's final reply, rejects on any SMTP error. */
export function sendViaSmtp(
  cfg: SmtpConfig,
  msg: SmtpMessage,
  opts: { timeoutMs?: number; rejectUnauthorized?: boolean } = {}
): Promise<string> {
  if (!msg.recipients.length) return Promise.reject(new Error("smtp: no recipients"));
  return new Promise((resolve, reject) => {
    let buffer = "";
    let waiting: ((reply: { code: number; text: string }) => void) | null = null;
    let finished = false;
    const socket = tls.connect({
      host: cfg.host,
      port: cfg.port,
      servername: cfg.host,
      rejectUnauthorized: opts.rejectUnauthorized ?? true,
    });
    const fail = (err: Error) => {
      if (finished) return;
      finished = true;
      socket.destroy();
      reject(err);
    };
    socket.setTimeout(opts.timeoutMs ?? 20000, () => fail(new Error("smtp: timed out")));
    socket.on("error", fail);
    socket.on("close", () => fail(new Error("smtp: connection closed")));
    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      // A complete reply ends with a line of the form "250 text" (code, then a space).
      const lines = buffer.split("\r\n");
      for (let i = 0; i < lines.length - 1; i++) {
        if (/^\d{3} /.test(lines[i]) || /^\d{3}$/.test(lines[i])) {
          const text = lines.slice(0, i + 1).join("\n");
          buffer = lines.slice(i + 1).join("\r\n");
          const cb = waiting;
          waiting = null;
          cb?.({ code: Number(lines[i].slice(0, 3)), text });
          return;
        }
      }
    });
    const reply = () => new Promise<{ code: number; text: string }>((r) => (waiting = r));
    const expect = async (codes: number[], what: string) => {
      const res = await reply();
      if (!codes.includes(res.code)) throw new Error(`smtp ${what}: ${res.text.slice(0, 200)}`);
      return res;
    };
    const cmd = (line: string, codes: number[], what: string) => {
      const p = expect(codes, what);
      socket.write(line + "\r\n");
      return p;
    };

    (async () => {
      await expect([220], "greeting");
      await cmd(`EHLO ${cfg.user.split("@")[1] || "localhost"}`, [250], "EHLO");
      await cmd("AUTH LOGIN", [334], "AUTH");
      await cmd(b64(cfg.user), [334], "AUTH user");
      await cmd(b64(cfg.pass), [235], "AUTH password");
      await cmd(`MAIL FROM:<${cfg.user}>`, [250], "MAIL FROM");
      for (const r of msg.recipients) await cmd(`RCPT TO:<${noNewlines(r)}>`, [250, 251], "RCPT TO");
      await cmd("DATA", [354], "DATA");
      // Dot-stuffing: a line that starts with "." gets a second one.
      const body = buildMessage(cfg.user, msg).replace(/(^|\r\n)\./g, "$1..");
      const done = await cmd(`${body}\r\n.`, [250], "message");
      finished = true;
      socket.write("QUIT\r\n");
      socket.end();
      resolve(done.text);
    })().catch(fail);
  });
}

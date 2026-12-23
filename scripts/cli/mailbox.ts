// A person knows the address of their mailbox and a password. The names of its servers are looked up, and the login is
// tried before anything is written down.
import { spawn } from "node:child_process";
import { resolveMx, resolveSrv } from "node:dns/promises";
import { join } from "node:path";
import { collect } from "@stem-cell/medium";
import type { Person } from "./ask.js";
import { ROOT } from "./context.js";

export interface Servers {
  imapHost: string;
  imapPort: number;
  smtpHost: string;
  smtpPort: number;
}
export interface Login extends Servers {
  user: string;
  password: string;
}
export interface Service {
  servers?: Servers;
  /** which kind of password it wants, and where that is made */
  password?: string;
  /** why no program gets in at all */
  cannot?: string;
}

const at = (imapHost: string, smtpHost: string, smtpPort = 465): Servers => ({ imapHost, imapPort: 993, smtpHost, smtpPort });

/** By the server that takes the mail of a domain: a firm's own address often lives at one of these. */
const KNOWN: [RegExp, Service][] = [
  [/(^|\.)google(mail)?\.com$/, { servers: at("imap.gmail.com", "smtp.gmail.com"), password: "Google wants an app password, 16 letters made for one program: https://myaccount.google.com/apppasswords (it needs 2-Step Verification)" }],
  [/\.outlook\.com$/, { cannot: "Microsoft lets no program in with a password, so this mailbox cannot be used" }],
  [/\.protonmail\.ch$/, { cannot: "Proton opens a mailbox to its own programs only, so this one cannot be used" }],
  [/\.icloud\.com$/, { servers: at("imap.mail.me.com", "smtp.mail.me.com", 587), password: "Apple wants an app-specific password: https://account.apple.com, Sign-In and Security" }],
  [/\.yahoodns\.net$/, { servers: at("imap.mail.yahoo.com", "smtp.mail.yahoo.com"), password: "Yahoo wants an app password: https://login.yahoo.com/account/security" }],
  [/\.messagingengine\.com$/, { servers: at("imap.fastmail.com", "smtp.fastmail.com"), password: "Fastmail wants an app password: Settings, Privacy & Security" }],
  [/\.gmx\.net$/, { servers: at("imap.gmx.net", "mail.gmx.net"), password: "In GMX, access for other programs (IMAP) has to be switched on in the settings first" }],
  [/\.web\.de$/, { servers: at("imap.web.de", "smtp.web.de", 587), password: "In WEB.DE, access for other programs (IMAP) has to be switched on in the settings first" }],
];

/** The two questions that DNS answers; tests give their own. */
export interface Dns {
  mx(domain: string): Promise<{ exchange: string; priority: number }[]>;
  srv(name: string): Promise<{ name: string; port: number }[]>;
}
const DNS: Dns = { mx: resolveMx, srv: resolveSrv };

/** Whose servers a domain uses: one of the big services, or what the domain itself says (RFC 6186). Empty: nobody knows. */
export async function lookUp(domain: string, dns: Dns = DNS): Promise<Service> {
  const none = (): [] => [];
  const first = async (service: string): Promise<{ name: string; port: number } | undefined> => (await dns.srv(`_${service}._tcp.${domain}`).catch(none)).find((r) => r.name && r.port);
  const mx = (await dns.mx(domain).catch(none)).sort((a, b) => a.priority - b.priority)[0]?.exchange.toLowerCase();
  const known = mx && KNOWN.find(([takes]) => takes.test(mx))?.[1];
  if (known) return known;
  const [imap, smtp] = [await first("imaps"), (await first("submissions")) ?? (await first("submission"))];
  return imap && smtp ? { servers: { imapHost: imap.name, imapPort: imap.port, smtpHost: smtp.name, smtpPort: smtp.port } } : {};
}

/** Asks the worker that will do it later, so what works here works there. Undefined: we are in. */
export async function tryLogin(l: Login): Promise<string | undefined> {
  const { password, ...config } = l;
  const child = spawn("python3", [join(ROOT, "genome", "mail-gateway", "steps", "bridge.py")], { env: { ...process.env, MAIL_PASSWORD: password }, stdio: ["pipe", "pipe", "pipe"] });
  child.stdin.on("error", () => undefined).end(JSON.stringify({ protocol: 1, type: "login", config }));
  try {
    const { stdout, stderr } = await collect(child, { timeoutMs: 70_000, label: "the mail server" });
    const said = JSON.parse(stdout || "{}") as { ok?: boolean; error?: string };
    return said.ok ? undefined : (said.error ?? (stderr.trim().split("\n").at(-1) || "no answer"));
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? "python3 is not installed here, and the mail needs it" : (e as Error).message;
  }
}

const isAddress = (s: string): boolean => /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(s);
/** A name that DNS gave for a domain and that is not of this domain might be somebody's who tampers with DNS. */
const ofDomain = (host: string, domain: string): boolean => host === domain || host.endsWith(`.${domain}`);

/** Everything about a mailbox from its owner. An empty answer anywhere means "not now", and nothing has been written. */
export async function askMailbox(who: Person, o: { question?: string; look?: typeof lookUp; tryIt?: typeof tryLogin } = {}): Promise<Login | undefined> {
  const user = await who.text(o.question ?? "The mail address");
  if (!user) return undefined;
  if (!isAddress(user)) {
    who.tell(`"${user}" is no mail address`);
    return askMailbox(who, o);
  }
  const domain = user.slice(user.lastIndexOf("@") + 1).toLowerCase();
  const service = await (o.look ?? lookUp)(domain);
  if (service.cannot) {
    who.tell(`${service.cannot}. Another address will do, too: the workers can write to you from anywhere`);
    return askMailbox(who, o);
  }
  const servers = service.servers ?? (await askServers(who, domain));
  if (!servers) return undefined;
  const hosts = [...new Set([servers.imapHost, servers.smtpHost])];
  who.tell(`· its servers: ${hosts.join(" and ")}`);
  if (!service.password && service.servers && !hosts.every((h) => ofDomain(h, domain)) && !(await who.yes("They are called otherwise than your address. Do you know them?", false))) return undefined;
  if (service.password) who.tell(`· ${service.password}`);
  for (;;) {
    const typed = await who.secret("The password");
    if (!typed) return undefined;
    // Google shows it in four groups, and the spaces are not part of it
    const login: Login = { ...servers, user, password: servers.imapHost === "imap.gmail.com" ? typed.replace(/\s+/g, "") : typed };
    who.tell("· trying it; nothing is read and nothing is sent");
    const no = await (o.tryIt ?? tryLogin)(login);
    if (no === undefined) return login;
    who.tell(`❌ ${no}\n   Once more, or an empty answer to leave it`);
  }
}

async function askServers(who: Person, domain: string): Promise<Servers | undefined> {
  who.tell(`· ${domain} does not say which servers it uses. The help pages of your mail service do: IMAP reads, SMTP sends`);
  const imap = await who.text("The IMAP server");
  const smtp = imap && (await who.text("The SMTP server"));
  if (!smtp) return undefined;
  const [[imapHost, imapPort], [smtpHost, smtpPort]] = [imap, smtp].map((s) => s.split(":")) as [string[], string[]];
  return { imapHost: imapHost!, imapPort: Number(imapPort) || 993, smtpHost: smtpHost!, smtpPort: Number(smtpPort) || 465 };
}

import "server-only";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { eq } from "drizzle-orm";
import { db } from "@/server/db";
import { companies, instanceBranding } from "@/server/db/schema";
import { writeAudit } from "@/server/services/audit";
import { NotFoundError } from "@/server/services/errors";
import { assertInScope, type CompanyScope } from "@/server/auth/company-scope";
import { getStorage } from "@/server/storage";
import { normalizeHex } from "@/lib/brand-color";

/**
 * Branding for the whole instance and for each company: a name, a logo, and one
 * accent color. See docs/BRANDING.md.
 *
 * A logo is stored under a key we generate and served back with the type we
 * sniffed from its own bytes, never the type the browser claimed. SVG is not
 * accepted: an SVG is a document that can carry script, and a logo renders in
 * every signed-in page including the sign-in screen.
 */

export const MAX_LOGO_BYTES = 1024 * 1024;

/** Raster formats every browser draws, identified by their own first bytes. */
const SIGNATURES: {
  mime: string;
  extension: string;
  matches: (bytes: Buffer) => boolean;
}[] = [
  {
    mime: "image/png",
    extension: "png",
    matches: (b) =>
      b
        .subarray(0, 8)
        .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  },
  {
    mime: "image/jpeg",
    extension: "jpg",
    matches: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  },
  {
    mime: "image/webp",
    extension: "webp",
    matches: (b) =>
      b.subarray(0, 4).toString("ascii") === "RIFF" &&
      b.subarray(8, 12).toString("ascii") === "WEBP",
  },
];

/** A tab icon may also be the format browsers have taken for one since the start. */
const ICON_SIGNATURES: typeof SIGNATURES = [
  ...SIGNATURES,
  {
    mime: "image/x-icon",
    extension: "ico",
    matches: (b) => b[0] === 0 && b[1] === 0 && b[2] === 1 && b[3] === 0,
  },
];

export const LOGO_ACCEPT = SIGNATURES.map((signature) => signature.mime).join(",");
export const ICON_ACCEPT = ICON_SIGNATURES.map((signature) => signature.mime).join(",");

export class UnsupportedLogoError extends Error {
  constructor(icon = false) {
    super(icon ? "A tab icon must be a PNG, JPEG, WebP, or ICO image" : "A logo must be a PNG, JPEG, or WebP image");
    this.name = "UnsupportedLogoError";
  }
}

export class LogoTooLargeError extends Error {
  constructor() {
    super(
      `A logo must be smaller than ${Math.round(MAX_LOGO_BYTES / 1024)} KB`,
    );
    this.name = "LogoTooLargeError";
  }
}

/** The type a file actually is, or null. The declared type is not consulted. */
export function sniffImage(bytes: Buffer, icon = false): { mime: string; extension: string } | null {
  const found = (icon ? ICON_SIGNATURES : SIGNATURES).find((signature) => signature.matches(bytes));
  return found ? { mime: found.mime, extension: found.extension } : null;
}

const hexColor = z
  .string()
  .trim()
  .optional()
  .nullable()
  .transform((value) => (value ? normalizeHex(value) : null));

export const brandingInputSchema = z.object({
  name: z.string().trim().max(60).optional().nullable(),
  /** The instance's slots are fixed: primary is light mode, alternate is dark. */
  scheme: z.enum(["light", "dark"]).default("light"),
  accent: hexColor,
  altAccent: hexColor,
  accentText: hexColor,
  altAccentText: hexColor,
  showPoweredBy: z.boolean().default(true),
  kbPoweredByName: z.string().trim().max(60).optional().nullable(),
});

export type BrandingInput = z.input<typeof brandingInputSchema>;

export type BrandScheme = "light" | "dark";

export type Branding = {
  name: string | null;
  /** Which mode the primary logo and accent were drawn for. */
  scheme: BrandScheme;
  accent: string | null;
  /** The exact color for the other mode, when one was given. */
  altAccent: string | null;
  /** Text on the accent, per slot; null means black or white, whichever reads. */
  accentText: string | null;
  altAccentText: string | null;
  /** Whether the "Powered by" credit is shown. */
  showPoweredBy: boolean;
  /** The operator's own name on the public knowledge base's credit, or null for the vendor's. */
  kbPoweredByName: string | null;
  /** Ready to put in an img src, with a version so a replaced logo shows up. */
  logoUrl: string | null;
  /** The logo for the other mode, when one was uploaded. */
  altLogoUrl: string | null;
  /** An uploaded tab icon per mode: its version and type, or null for the mark. */
  icon: BrandIcon | null;
  altIcon: BrandIcon | null;
};

export type BrandIcon = { version: string; mime: string };

/** Which of the two slots a logo or color belongs to. */
export type BrandSlot = "primary" | "alt";
/** The instance has two more: a tab icon per mode. */
export type InstanceSlot = BrandSlot | "icon" | "altIcon";

export const INSTANCE_SLOTS: InstanceSlot[] = ["primary", "alt", "icon", "altIcon"];

export function instanceSlot(value: string | null | undefined): InstanceSlot {
  return INSTANCE_SLOTS.find((slot) => slot === value) ?? "primary";
}

const KEY_COLUMNS = {
  primary: { key: "logoKey", mime: "logoMime" },
  alt: { key: "altLogoKey", mime: "altLogoMime" },
  icon: { key: "iconKey", mime: "iconMime" },
  altIcon: { key: "altIconKey", mime: "altIconMime" },
} as const;

function iconOf(key: string | null, mime: string | null): BrandIcon | null {
  return key ? { version: version(key), mime: mime ?? "application/octet-stream" } : null;
}

export function otherScheme(scheme: BrandScheme): BrandScheme {
  return scheme === "light" ? "dark" : "light";
}

/** A key's own uuid doubles as the cache-busting version: a new upload, a new key. */
function version(logoKey: string | null): string {
  return logoKey
    ? (logoKey.split("/").pop()?.split(".")[0]?.slice(0, 12) ?? "1")
    : "1";
}

export async function getInstanceBranding(): Promise<Branding> {
  const [row] = await db
    .select()
    .from(instanceBranding)
    .where(eq(instanceBranding.id, true))
    .limit(1);
  if (!row) {
    return {
      name: null,
      scheme: "light",
      accent: null,
      altAccent: null,
      accentText: null,
      altAccentText: null,
      showPoweredBy: true,
      kbPoweredByName: null,
      logoUrl: null,
      altLogoUrl: null,
      icon: null,
      altIcon: null,
    };
  }

  return {
    name: row.name,
    scheme: (row.scheme === "dark" ? "dark" : "light") as BrandScheme,
    accent: row.accent,
    altAccent: row.altAccent,
    accentText: row.accentText,
    altAccentText: row.altAccentText,
    showPoweredBy: row.showPoweredBy,
    kbPoweredByName: row.kbPoweredByName,
    logoUrl: row.logoKey
      ? `/api/branding/logo?v=${version(row.logoKey)}`
      : null,
    altLogoUrl: row.altLogoKey
      ? `/api/branding/logo?variant=alt&v=${version(row.altLogoKey)}`
      : null,
    icon: iconOf(row.iconKey, row.iconMime),
    altIcon: iconOf(row.altIconKey, row.altIconMime),
  };
}

export async function setInstanceBranding(
  input: BrandingInput,
  actorId: string,
): Promise<void> {
  const data = brandingInputSchema.parse(input);

  const values = {
    name: data.name || null,
    // Fixed since the slots became the modes; kept so an older row still reads.
    scheme: "light" as const,
    accent: data.accent,
    altAccent: data.altAccent,
    accentText: data.accentText,
    altAccentText: data.altAccentText,
    showPoweredBy: data.showPoweredBy,
    kbPoweredByName: data.kbPoweredByName || null,
  };

  await db.transaction(async (tx) => {
    await tx
      .insert(instanceBranding)
      .values({ id: true, ...values, updatedBy: actorId })
      .onConflictDoUpdate({
        target: instanceBranding.id,
        set: { ...values, updatedAt: new Date(), updatedBy: actorId },
      });

    await writeAudit(
      {
        userId: actorId,
        action: "branding.updated",
        entity: "instance",
        entityId: null,
        detail: values,
      },
      tx,
    );
  });
}

async function storeLogo(prefix: string, file: File, icon = false): Promise<{ key: string; mime: string }> {
  if (file.size === 0 || file.size > MAX_LOGO_BYTES) throw new LogoTooLargeError();

  const bytes = Buffer.from(await file.arrayBuffer());
  const kind = sniffImage(bytes, icon);
  if (!kind) throw new UnsupportedLogoError(icon);

  const key = `branding/${prefix}/${randomUUID()}.${kind.extension}`;
  const storage = await getStorage();
  await storage.put(key, bytes, kind.mime);
  return { key, mime: kind.mime };
}

/** The old object is best effort: a stale blob is better than a broken logo. */
async function forget(key: string | null): Promise<void> {
  if (!key) return;
  try {
    const storage = await getStorage();
    await storage.delete(key);
  } catch {
    // Left for the operator; the row no longer points at it.
  }
}

export async function setInstanceLogo(
  file: File,
  actorId: string,
  slot: InstanceSlot = "primary",
): Promise<void> {
  const [existing] = await db.select().from(instanceBranding).where(eq(instanceBranding.id, true)).limit(1);
  const isIcon = slot === "icon" || slot === "altIcon";
  const stored = await storeLogo(isIcon ? "instance-icon" : "instance", file, isIcon);

  const columns = KEY_COLUMNS[slot];
  const values = { [columns.key]: stored.key, [columns.mime]: stored.mime };

  await db.transaction(async (tx) => {
    await tx
      .insert(instanceBranding)
      .values({ id: true, ...values, updatedBy: actorId })
      .onConflictDoUpdate({
        target: instanceBranding.id,
        set: { ...values, updatedAt: new Date(), updatedBy: actorId },
      });

    await writeAudit(
      {
        userId: actorId,
        action: "branding.logo_set",
        entity: "instance",
        entityId: null,
        detail: { slot },
      },
      tx,
    );
  });

  await forget(existing?.[columns.key] ?? null);
}

export async function clearInstanceLogo(
  actorId: string,
  slot: InstanceSlot = "primary",
): Promise<void> {
  const [existing] = await db.select().from(instanceBranding).where(eq(instanceBranding.id, true)).limit(1);
  const columns = KEY_COLUMNS[slot];
  const key = existing?.[columns.key];
  if (!key) return;

  const cleared = { [columns.key]: null, [columns.mime]: null };

  await db.transaction(async (tx) => {
    await tx
      .update(instanceBranding)
      .set({ ...cleared, updatedAt: new Date(), updatedBy: actorId })
      .where(eq(instanceBranding.id, true));

    await writeAudit(
      {
        userId: actorId,
        action: "branding.logo_cleared",
        entity: "instance",
        entityId: null,
        detail: { slot },
      },
      tx,
    );
  });

  await forget(key);
}

/** The bytes behind the instance logo or tab icon, for the route that serves it. */
export async function readInstanceLogo(
  slot: InstanceSlot = "primary",
): Promise<{ body: Buffer; mime: string } | null> {
  const [row] = await db.select().from(instanceBranding).where(eq(instanceBranding.id, true)).limit(1);
  const columns = KEY_COLUMNS[slot];
  const key = row?.[columns.key];
  if (!key) return null;

  const storage = await getStorage();
  const mime = row?.[columns.mime] ?? "application/octet-stream";
  return { body: await storage.get(key), mime };
}

/* ---------- Per company ---------- */

export async function getCompanyBranding(
  companyId: string,
  scope: CompanyScope,
): Promise<Branding> {
  assertInScope(scope, companyId);

  const [row] = await db
    .select({
      scheme: companies.brandScheme,
      accent: companies.accent,
      altAccent: companies.altAccent,
      logoKey: companies.logoKey,
      altLogoKey: companies.altLogoKey,
    })
    .from(companies)
    .where(eq(companies.id, companyId))
    .limit(1);
  if (!row) throw new NotFoundError("Company");

  return {
    name: null,
    scheme: (row.scheme === "dark" ? "dark" : "light") as BrandScheme,
    accent: row.accent,
    altAccent: row.altAccent,
    accentText: null,
    altAccentText: null,
    kbPoweredByName: null,
    showPoweredBy: true,
    logoUrl: row.logoKey
      ? `/api/companies/${companyId}/logo?v=${version(row.logoKey)}`
      : null,
    altLogoUrl: row.altLogoKey
      ? `/api/companies/${companyId}/logo?variant=alt&v=${version(row.altLogoKey)}`
      : null,
    icon: null,
    altIcon: null,
  };
}

export async function setCompanyBranding(
  companyId: string,
  input: { scheme?: string; accent?: string | null; altAccent?: string | null },
  actorId: string,
  scope: CompanyScope,
): Promise<void> {
  assertInScope(scope, companyId);

  const values = {
    brandScheme: input.scheme === "dark" ? "dark" : "light",
    accent: input.accent ? normalizeHex(input.accent) : null,
    altAccent: input.altAccent ? normalizeHex(input.altAccent) : null,
  };

  await db.transaction(async (tx) => {
    const [row] = await tx
      .update(companies)
      .set(values)
      .where(eq(companies.id, companyId))
      .returning({ id: companies.id });
    if (!row) throw new NotFoundError("Company");

    await writeAudit(
      {
        userId: actorId,
        action: "branding.updated",
        entity: "company",
        entityId: companyId,
        detail: values,
      },
      tx,
    );
  });
}

export async function setCompanyLogo(
  companyId: string,
  file: File,
  actorId: string,
  scope: CompanyScope,
  slot: BrandSlot = "primary",
): Promise<void> {
  assertInScope(scope, companyId);

  const [existing] = await db
    .select({ logoKey: companies.logoKey, altLogoKey: companies.altLogoKey })
    .from(companies)
    .where(eq(companies.id, companyId))
    .limit(1);
  if (!existing) throw new NotFoundError("Company");

  const stored = await storeLogo(`company/${companyId}`, file);
  const values =
    slot === "alt"
      ? { altLogoKey: stored.key, altLogoMime: stored.mime }
      : { logoKey: stored.key, logoMime: stored.mime };

  await db.transaction(async (tx) => {
    await tx.update(companies).set(values).where(eq(companies.id, companyId));

    await writeAudit(
      {
        userId: actorId,
        action: "branding.logo_set",
        entity: "company",
        entityId: companyId,
        detail: { slot },
      },
      tx,
    );
  });

  await forget(
    (slot === "alt" ? existing.altLogoKey : existing.logoKey) ?? null,
  );
}

export async function clearCompanyLogo(
  companyId: string,
  actorId: string,
  scope: CompanyScope,
  slot: BrandSlot = "primary",
): Promise<void> {
  assertInScope(scope, companyId);

  const [existing] = await db
    .select({ logoKey: companies.logoKey, altLogoKey: companies.altLogoKey })
    .from(companies)
    .where(eq(companies.id, companyId))
    .limit(1);
  const key = slot === "alt" ? existing?.altLogoKey : existing?.logoKey;
  if (!key) return;

  const cleared =
    slot === "alt"
      ? { altLogoKey: null, altLogoMime: null }
      : { logoKey: null, logoMime: null };

  await db.transaction(async (tx) => {
    await tx.update(companies).set(cleared).where(eq(companies.id, companyId));

    await writeAudit(
      {
        userId: actorId,
        action: "branding.logo_cleared",
        entity: "company",
        entityId: companyId,
        detail: { slot },
      },
      tx,
    );
  });

  await forget(key);
}

/**
 * Whether a company's logo is the same picture as the instance's, in either
 * mode. A company that is the operator's own often carries the same file, and
 * drawing it twice side by side reads as a mistake.
 *
 * Compared by content, since each upload is stored under a fresh key. A key
 * never changes what it holds, so the answer is kept per pair of keys.
 */
const sameLogoCache = new Map<string, boolean>();

export async function companyLogoMatchesInstance(
  companyId: string,
  scope: CompanyScope,
): Promise<boolean> {
  assertInScope(scope, companyId);

  const [[company], [instance]] = await Promise.all([
    db
      .select({ logoKey: companies.logoKey })
      .from(companies)
      .where(eq(companies.id, companyId))
      .limit(1),
    db
      .select({ logoKey: instanceBranding.logoKey, altLogoKey: instanceBranding.altLogoKey })
      .from(instanceBranding)
      .where(eq(instanceBranding.id, true))
      .limit(1),
  ]);
  const own = company?.logoKey;
  const theirs = [instance?.logoKey, instance?.altLogoKey].filter(
    (key): key is string => !!key,
  );
  if (!own || theirs.length === 0) return false;

  const cacheKey = [own, ...theirs].join("|");
  const cached = sameLogoCache.get(cacheKey);
  if (cached !== undefined) return cached;

  let same = false;
  try {
    const storage = await getStorage();
    const digest = async (key: string) =>
      createHash("sha256").update(await storage.get(key)).digest("hex");
    const [mine, ...others] = await Promise.all([own, ...theirs].map(digest));
    same = others.includes(mine as string);
  } catch {
    // A missing blob is no reason to hide a logo: show both, as before.
    return false;
  }
  if (sameLogoCache.size > 256) sameLogoCache.clear();
  sameLogoCache.set(cacheKey, same);
  return same;
}

/** The bytes behind a company logo, for the route that serves it. */
export async function readCompanyLogo(
  companyId: string,
  scope: CompanyScope,
  slot: BrandSlot = "primary",
): Promise<{ body: Buffer; mime: string } | null> {
  assertInScope(scope, companyId);

  const [row] = await db
    .select({
      logoKey: companies.logoKey,
      logoMime: companies.logoMime,
      altLogoKey: companies.altLogoKey,
      altLogoMime: companies.altLogoMime,
    })
    .from(companies)
    .where(eq(companies.id, companyId))
    .limit(1);

  const key = slot === "alt" ? row?.altLogoKey : row?.logoKey;
  if (!key) return null;

  const storage = await getStorage();
  const mime =
    (slot === "alt" ? row?.altLogoMime : row?.logoMime) ??
    "application/octet-stream";
  return { body: await storage.get(key), mime };
}

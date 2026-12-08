import { prisma } from "./db.js";

/** userId -> name the viewer saved for that person. Unsaved people are absent. */
export async function contactNameMap(viewerId: string): Promise<Map<string, string>> {
  const rows = await prisma.contact.findMany({
    where: { ownerId: viewerId },
    select: { contactUserId: true, name: true },
  });
  return new Map(rows.map((r) => [r.contactUserId, r.name]));
}

/** What the viewer sees for another person: their saved name, else just the phone number. */
export function nameFor(
  names: Map<string, string>,
  user: { id: string; phone: string },
): string {
  return names.get(user.id) || user.phone;
}

export function toContactDto(
  c: { contactUserId: string; name: string; contactUser: { id: string; phone: string; avatarUrl: string | null; about: string | null } },
) {
  return {
    id: c.contactUserId,
    user_id: c.contactUserId,
    name: c.name,
    phone: c.contactUser.phone,
    phone_display: c.contactUser.phone,
    avatar_url: c.contactUser.avatarUrl,
    about: c.contactUser.about,
  };
}

import { prisma } from "./db.js";

/** True if either user has blocked the other. */
export async function isBlockedEitherWay(userA: string, userB: string): Promise<boolean> {
  const row = await prisma.block.findFirst({
    where: {
      OR: [
        { blockerId: userA, blockedId: userB },
        { blockerId: userB, blockedId: userA },
      ],
    },
    select: { id: true },
  });
  return Boolean(row);
}

/** Prisma where-fragment: hide messages that were sent to this user while a block was active. */
export function notSuppressedFor(userId: string) {
  return { NOT: { suppressed: true, senderId: { not: userId } } };
}

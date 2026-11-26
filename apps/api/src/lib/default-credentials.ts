import bcrypt from 'bcryptjs';
import { prisma } from '../db.js';

/**
 * كلمات مرور التطوير التي يضعها prisma/seed.ts عند غياب SEED_OWNER_PASSWORD / SEED_SELLER_PASSWORD.
 * يجب ألا تبقى صالحة على أي جهاز يحوي بيانات حقيقية.
 */
export const DEV_DEFAULT_CREDENTIALS: ReadonlyArray<{ username: string; password: string }> = [
  { username: 'admin', password: 'Admin@2026' },
  { username: 'seller', password: 'Seller@2026' },
];

/** أسماء الحسابات النشطة التي ما زالت تقبل كلمة مرور التطوير الافتراضية */
export async function findAccountsWithDefaultPasswords(): Promise<string[]> {
  const users = await prisma.user.findMany({
    where: { username: { in: DEV_DEFAULT_CREDENTIALS.map((c) => c.username) }, active: true },
    select: { username: true, passwordHash: true },
  });
  const weak: string[] = [];
  for (const user of users) {
    const cred = DEV_DEFAULT_CREDENTIALS.find((c) => c.username === user.username);
    if (cred && (await bcrypt.compare(cred.password, user.passwordHash))) weak.push(user.username);
  }
  return weak;
}

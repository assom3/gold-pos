-- يُنفَّذ مرة واحدة فقط عند إنشاء volume بيانات MySQL لأول مرة.
-- قواعد اختبار معزولة بجانب قاعدة التطوير gold_pos:
--   gold_pos_test          → اختبارات تكاملية/حِمل دون لمس بيانات التطوير
--   gold_pos_restore_test  → هدف فحص الاستعادة (npm run test:restore)
CREATE DATABASE IF NOT EXISTS gold_pos_test CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
CREATE DATABASE IF NOT EXISTS gold_pos_restore_test CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
GRANT ALL PRIVILEGES ON `gold\_pos\_%`.* TO 'gold'@'%';
GRANT ALL PRIVILEGES ON `prisma\_migrate\_shadow\_db\_%`.* TO 'gold'@'%';
FLUSH PRIVILEGES;

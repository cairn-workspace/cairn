import "../../App";
import { openServerConnectionSheet } from "../../src/features/settings/ServerConnectionSheet";
import { lastMigrationSummary } from "../../src/store/app-store";

setTimeout(() => {
  lastMigrationSummary.set({
    targetOrigin: "https://cloud.example.com",
    bootstrapped: true,
    healthVerified: true,
    localBackup: {
      path: "/Users/ada/.cairn/backups/host-migration-2026.tar.gz",
      bytes: 32768,
      sha256: "abcdef0123456789fedcba9876543210",
    },
    localDataDeleted: true,
    litestream: {
      enabled: true,
      bucket: "cairn-backups",
      restoreDrillTimer: "cairn-litestream-restore-drill.timer",
      recoveryCommand: "litestream restore -o /var/lib/cairn/cairn.db s3://cairn-backups/cairn.db",
    },
  });
  openServerConnectionSheet("move");
}, 1200);

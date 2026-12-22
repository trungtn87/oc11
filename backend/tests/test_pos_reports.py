import json
from datetime import datetime, timedelta
from tempfile import TemporaryDirectory
from pathlib import Path
from unittest import TestCase
from unittest.mock import patch

from backend.app import pos_reports as reports


class TestPosReports(TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name) / "Drive"
        self.data = Path(tmp.name) / "POS" / "data"
        self.data.mkdir(parents=True)
        self.daily = self.root / "CSV theo ngày"
        self.archive = self.root / "05 — Báo cáo đã lưu"
        self.daily.mkdir(parents=True)
        self.archive.mkdir()
        env = patch.dict("os.environ", OC11_DATA_DIR=str(self.data))
        env.start()
        self.addCleanup(env.stop)

    def test_only_paired_drive(self):
        self.assertEqual(reports.export_pos()["status"], "disabled")
        config = self.data.parent.parent / "Assistant" / "config"
        config.mkdir(parents=True)
        paths = dict(drive_root=str(self.root), daily_csv=str(self.daily), reports=str(self.archive))
        (config / "paths.local.json").write_text(json.dumps(paths), encoding="utf-8-sig")
        self.assertIsNone(reports.drive_root())
        settings = {"backup_folder": str(self.root / "Backups" / "POS")}
        (self.data / "settings.json").write_text(json.dumps(settings), encoding="utf-8")
        self.assertEqual(reports.drive_root(), self.root)

    def test_catch_up_and_preserve_closed_day(self):
        stamp = datetime(2026, 1, 31, 22, tzinfo=reports.VN)
        rows = {"2026-01-31": (100, 1, 100, 0, 0, 0)}
        with patch.object(reports, "snapshot", return_value=(rows, 0)):
            reports.refresh(self.root, stamp)
            csv = self.daily / "oc11_daily_2026-01-31.csv"
            closed = csv.read_bytes().replace(b",OPEN,", b",CLOSED,")
            csv.write_bytes(closed)
            rows["2026-02-02"] = (200, 1, 200, 0, 0, 0)
            later = stamp + timedelta(days=3)
            reports.refresh(self.root, later)
            reports.refresh(self.root, later)
            self.assertEqual(csv.read_bytes(), closed)
            self.assertFalse((self.daily / "oc11_daily_2026-02-01.csv").exists())
            self.assertTrue((self.daily / "oc11_daily_2026-02-02.csv").exists())
            for period in ["tháng kết thúc 2026-01-31", "tuần kết thúc 2026-02-01",
                           "ngày kết thúc 2026-02-01"]:
                path = self.archive / f"Ốc 11 - Báo cáo {period}.txt"
                self.assertIn("Chưa xác nhận", path.read_text(encoding="utf-8-sig"))

    def test_open_only_recovers_missing_yesterday(self):
        stamp = datetime(2026, 2, 1, 8, tzinfo=reports.VN)
        rows = {"2026-02-01": (300, 1, 300, 0, 0, 0)}
        yesterday = self.daily / "oc11_daily_2026-01-31.csv"
        today = self.daily / "oc11_daily_2026-02-01.csv"
        with patch.object(reports, "snapshot", return_value=(rows, 0)) as snapshot:
            def open_pos():
                return reports.refresh(self.root, stamp, check_yesterday=True)["status"]

            self.assertEqual(open_pos(), "empty")
            self.assertFalse(yesterday.exists())
            rows["2026-01-31"] = (200, 1, 200, 0, 0, 0)
            self.assertEqual(open_pos(), "saved")
            original = yesterday.read_bytes()
            self.assertFalse(today.exists())
            self.assertNotIn("2026-02-01 |", (self.daily / reports.SUMMARY).read_text(encoding="utf-8-sig"))
            self.assertFalse(any(self.archive.iterdir()))
            snapshot.reset_mock()
            self.assertEqual(open_pos(), "exists")
            snapshot.assert_not_called()
            reports.refresh(self.root, stamp)
            self.assertTrue(today.exists())
            self.assertEqual(yesterday.read_bytes(), original)


def test_save_day_compares_legacy_local_timestamps_with_aware_exports(tmp_path):
    day = "2026-01-31"
    path = tmp_path / f"oc11_daily_{day}.csv"
    values = [0] * 7
    reports.save_day(tmp_path, day, values, 0, datetime(2026, 1, 31, 12))
    legacy = path.read_text(encoding="utf-8-sig").replace("+07:00", "")
    path.write_text(legacy, encoding="utf-8-sig")
    reports.save_day(tmp_path, day, values, 0, datetime.fromisoformat("2026-01-31T04:00:00Z"))
    assert path.read_text(encoding="utf-8-sig") == legacy
    reports.save_day(tmp_path, day, values, 0, datetime.fromisoformat("2026-01-31T06:00:00Z"))
    assert "13:00:00+07:00" in path.read_text(encoding="utf-8-sig")

"""Compile the production C# printer renderer and exercise QR drawing on bitmaps.

Run on Windows: python backend/scripts/check_payment_qr_windows.py
No printer is opened and Oc11Thermal80.Print is never called. The exact C# source
embedded in pos.print_text is extracted with Python AST, rather than maintained
as a second copy. All PNG fixtures are temporary and contain synthetic accounts.
"""
from __future__ import annotations

import argparse
import ast
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile


ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from backend.app.payment_qr import (  # noqa: E402
    QR_PRINT_PREFIX, build_vietqr_payload, payment_qr_print_lines,
)


def production_csharp() -> str:
    module = ast.parse((ROOT / "backend/app/pos.py").read_text(encoding="utf-8"))
    function = next(node for node in module.body
                    if isinstance(node, ast.FunctionDef) and node.name == "print_text")
    script = next(
        node.value.value for node in ast.walk(function)
        if isinstance(node, ast.Assign)
        and any(isinstance(target, ast.Name) and target.id == "script" for target in node.targets)
        and isinstance(node.value, ast.Constant) and isinstance(node.value.value, str)
    )
    _, separator, source = script.partition("-TypeDefinition @'\n")
    if not separator:
        raise RuntimeError("Could not locate the production C# here-string.")
    source, separator, _ = source.partition("\n'@")
    if not separator or "private static float DrawPaymentQr" not in source:
        raise RuntimeError("Production QR renderer was not found; update the smoke-test extractor.")
    return source


# This driver deliberately calls the private drawing method via reflection.
# Compiling the production class checks the whole printer source, but never
# invokes PrintDocument.Print, an installed printer, or a Windows print dialog.
BITMAP_DRIVER = r"""
public static class Oc11QrBitmapCheck {
    public static string Check(string encoded, float dpi, string outputPath) {
        string[] rows = encoded.Split('/');
        int count = rows.Length;
        int dots = Math.Max(1, (int)Math.Floor(50f * dpi / 25.4f / count));
        float unit = dots * 25.4f / dpi;
        float size = unit * count;
        float left = 2f + (76f - size) / 2f;
        float top = 10f;
        int width = (int)Math.Ceiling(80f * dpi / 25.4f);
        int height = (int)Math.Ceiling(75f * dpi / 25.4f);
        System.Reflection.MethodInfo draw = typeof(Oc11Thermal80).GetMethod(
            "DrawPaymentQr", System.Reflection.BindingFlags.NonPublic
                | System.Reflection.BindingFlags.Static);
        if (draw == null) throw new Exception("Production DrawPaymentQr is missing.");
        using (Bitmap bitmap = new Bitmap(width, height)) {
            bitmap.SetResolution(dpi, dpi);
            using (Graphics graphics = Graphics.FromImage(bitmap)) {
                graphics.PageUnit = GraphicsUnit.Millimeter;
                graphics.Clear(Color.White);
                float end = (float)draw.Invoke(null,
                    new object[] { graphics, 2f, 76f, top, encoded });
                graphics.Flush();
                if (Math.Abs(end - (top + size + 2f)) > 0.05f || size < 44f || size > 50.1f)
                    throw new Exception("Unexpected QR dimensions or next text position.");
            }

            // Independently sample every module, including all four white
            // border modules, from actual GDI bitmap pixels.
            for (int row = 0; row < count; row++) {
                for (int col = 0; col < count; col++) {
                    int x = (int)Math.Floor((left + (col + 0.5f) * unit) * dpi / 25.4f);
                    int y = (int)Math.Floor((top + (row + 0.5f) * unit) * dpi / 25.4f);
                    int expected = rows[row][col] == '1' ? Color.Black.ToArgb() : Color.White.ToArgb();
                    if (bitmap.GetPixel(x, y).ToArgb() != expected)
                        throw new Exception("QR module mismatch at " + row + "," + col + " dpi=" + dpi);
                }
            }

            int minX = width, minY = height, maxX = -1, maxY = -1;
            for (int y = 0; y < height; y++) {
                for (int x = 0; x < width; x++) {
                    if (bitmap.GetPixel(x, y).R < 128) {
                        minX = Math.Min(minX, x); minY = Math.Min(minY, y);
                        maxX = Math.Max(maxX, x); maxY = Math.Max(maxY, y);
                    }
                }
            }
            int expectedX = (int)Math.Round((left + 4f * unit) * dpi / 25.4f);
            int expectedY = (int)Math.Round((top + 4f * unit) * dpi / 25.4f);
            int expectedWidth = (count - 8) * dots;
            if (Math.Abs(minX - expectedX) > 2 || Math.Abs(minY - expectedY) > 2
                || Math.Abs((maxX - minX + 1) - expectedWidth) > 2
                || Math.Abs((maxY - minY + 1) - expectedWidth) > 2)
                throw new Exception("QR black bounds are clipped or incorrectly scaled.");
            bitmap.Save(outputPath, System.Drawing.Imaging.ImageFormat.Png);
            return "PASS dpi=" + dpi + " modules=" + count + " checked_cells=" + (count * count)
                + " size_mm=" + size.ToString("F2", System.Globalization.CultureInfo.InvariantCulture);
        }
    }
}
"""


def fixtures() -> list[dict]:
    cases = [
        ("970422", "001234567890", 173000, "OC11 BH000001"),
        ("970416", "000123456789", 1, "OC11 BH999999"),
        ("970436", "1234567890123456789", 9_999_999_999_999, "OC11 BH000100"),
        ("970407", "z" * 19, 9_999_999_999_999, "z" * 50),
    ]
    result = []
    for bank, account, amount, memo in cases:
        payload = build_vietqr_payload(bank, account, amount, memo)
        lines = payment_qr_print_lines({
            "qr_payload": payload, "bank_name": "TEST BANK", "account_number": account,
            "account_name": "TEST ONLY", "amount": amount, "transfer_content": memo,
        })
        marker = next(line for line in lines if line.startswith(QR_PRINT_PREFIX))
        for dpi in (203, 300):
            result.append({"dpi": dpi, "matrix": marker[len(QR_PRINT_PREFIX):]})
    return result


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--extract-only", action="store_true",
                        help="Check source extraction and fixtures on a non-Windows host.")
    args = parser.parse_args()
    source, cases = production_csharp(), fixtures()
    if args.extract_only:
        print(f"Extracted {len(source)} C# characters and {len(cases)} bitmap fixtures; compilation requires Windows.")
        return
    if os.name != "nt":
        raise SystemExit("This native GDI smoke test requires Windows. Use --extract-only to check extraction.")

    script = (
        "$ErrorActionPreference = 'Stop'\n"
        "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding\n"
        "Add-Type -AssemblyName System.Drawing\n"
        "Add-Type -ReferencedAssemblies 'System.Drawing' -TypeDefinition @'\n"
        + source + "\n" + BITMAP_DRIVER + "\n'@\n"
        "$cases = Get-Content -LiteralPath $args[0] -Raw | ConvertFrom-Json\n"
        "$index = 0\n"
        "foreach ($case in $cases) {\n"
        "  $output = Join-Path $args[1] ('qr-' + $index + '.png')\n"
        "  [Oc11QrBitmapCheck]::Check([string]$case.matrix, [single]$case.dpi, $output)\n"
        "  $index++\n"
        "}\n"
    )
    with tempfile.TemporaryDirectory(prefix="oc11-qr-gdi-") as directory:
        working = Path(directory)
        script_path = working / "check.ps1"
        fixture_path = working / "fixtures.json"
        script_path.write_text(script, encoding="utf-8-sig")
        fixture_path.write_text(json.dumps(cases), encoding="utf-8")
        result = subprocess.run(
            ["powershell", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
             "-File", str(script_path), str(fixture_path), str(working)],
            capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=90,
        )
        if result.stdout:
            print(result.stdout, end="")
        if result.returncode:
            raise SystemExit(result.stderr or "Windows QR renderer check failed.")
        if len(list(working.glob("qr-*.png"))) != len(cases):
            raise SystemExit("The Windows renderer did not produce every bitmap fixture.")
    print("Windows QR renderer compiled and all 8 bitmap checks passed; no printer was used.")


if __name__ == "__main__":
    main()

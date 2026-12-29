import QRCode from "qrcode";

export async function renderQrSvg(payload: string): Promise<string> {
  return await QRCode.toString(payload, {
    type: "svg",
    errorCorrectionLevel: "M",
    margin: 2,
    width: 220,
    color: {
      dark: "#0f172a",
      light: "#ffffff",
    },
  });
}

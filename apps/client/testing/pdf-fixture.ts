export function twoPagePdf(externalUrl: string) {
  const stream = (content: string) => `<< /Length ${content.length} >>\nstream\n${content}\nendstream`;
  const objects = [
    `<< /Type /Catalog /Pages 2 0 R /OpenAction << /S /URI /URI (${externalUrl}) >> >>`,
    "<< /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 180 240] /Contents 5 0 R /Annots [7 0 R] >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 240 180] /Contents 6 0 R /Resources << /XObject << /External 8 0 R >> >> >>",
    stream("1 0 0 rg 30 30 90 120 re f"),
    stream("0 0 1 rg 10 20 120 90 re f /External Do"),
    `<< /Type /Annot /Subtype /Link /Rect [0 0 180 240] /A << /S /URI /URI (${externalUrl}) >> >>`,
    `<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length 0 /F << /Type /Filespec /FS /URL /F (${externalUrl}) >> >>\nstream\nendstream`,
  ];
  // Cross a frame boundary while keeping the actual document small and deterministic.
  let pdf = `%PDF-1.4\n%${" ".repeat(66_000)}\n`;
  const offsets = objects.map((object, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  pdf += offsets.map(offset => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(pdf);
}

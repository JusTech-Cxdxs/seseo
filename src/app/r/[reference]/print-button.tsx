"use client";

export function PrintButton() {
  return (
    <button type="button" className="btn-ghost print:hidden" onClick={() => window.print()} data-testid="print-receipt">
      Print or save as PDF
    </button>
  );
}

const englishNumbers = new Intl.NumberFormat('en-US');
const englishSizes = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 });
const byteUnits = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB', 'EiB'] as const;
const bytesPerUnit = 1024;

export function formatNumber(value: number): string {
  return englishNumbers.format(value);
}

export function formatByteSize(bytes: number, includeExact = false): string {
  let value = bytes;
  let unit = 0;
  while (value >= bytesPerUnit && unit < byteUnits.length - 1) {
    value /= bytesPerUnit;
    unit++;
  }
  const size = `${englishSizes.format(value)} ${byteUnits[unit]}`;
  return includeExact && unit > 0 ? `${size} (${formatNumber(bytes)} bytes)` : size;
}

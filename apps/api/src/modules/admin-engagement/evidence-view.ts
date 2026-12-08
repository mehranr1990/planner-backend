/** P4 evidence is scanned synchronously by the canonical StoragePort before attach.
 * No separate verdict is persisted here; every download revalidates the bytes. */
export function evidenceView(row: {
  id: string;
  filename: string;
  mediaType: string;
  size: number;
  createdAt: Date;
  state: string;
  scanEngine: string;
}) {
  const status =
    row.state === 'DELETING'
      ? 'UNAVAILABLE'
      : row.scanEngine === 'PENDING'
        ? 'SCAN_PENDING'
        : row.state === 'ATTACHED'
          ? 'AVAILABLE'
          : 'PROCESSING';
  return {
    id: row.id,
    filename: row.filename,
    mediaType: row.mediaType,
    size: row.size,
    createdAt: row.createdAt.toISOString(),
    status,
    downloadEligible: status === 'AVAILABLE',
  };
}

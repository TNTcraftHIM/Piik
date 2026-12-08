import { Fragment } from "react";

export function fingerprintBytes(hex: string) {
  return hex.toUpperCase().match(/../g) ?? [];
}

export function CertificateFingerprint({ bytes }: { bytes: string[] }) {
  return <code dir="ltr">{bytes.map((byte, index) => <Fragment key={index}>{byte}{index < bytes.length - 1 && <>:<wbr /></>}</Fragment>)}</code>;
}

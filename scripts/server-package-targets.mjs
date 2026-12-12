// Fixed self-describing archive names per target; full source revision stays
// in REVISION and the schema-2 release descriptor.
export const SERVER_PACKAGE_TARGETS = [
  { id: "server", goos: "linux", goarch: "amd64", rustTarget: "x86_64-unknown-linux-musl" },
  { id: "server-linux-arm64", goos: "linux", goarch: "arm64", rustTarget: "aarch64-unknown-linux-musl" },
  { id: "server-windows-amd64", goos: "windows", goarch: "amd64", rustTarget: "x86_64-pc-windows-msvc" },
];

export function serverReleaseNames(target) {
  const stem = `piik-server-${target.goos}-${target.goarch}`;
  const extension = target.goos === "windows" ? "zip" : "tar.gz";
  return { artifact: `${stem}.${extension}`, manifest: `${stem}.manifest.tsv`, descriptor: `${stem}.release.json` };
}

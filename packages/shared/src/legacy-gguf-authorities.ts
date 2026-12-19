// Only reviewed original-writer evidence belongs here. No released GGUF
// writer has established a trustworthy historical record yet. Never accept
// a verification key or the permitted uses from an installation or a peer.
export const legacyGgufAuthorities: readonly {
  rule: string;
  publicKey: string;
  allowWorkReuse: boolean;
}[] = [];

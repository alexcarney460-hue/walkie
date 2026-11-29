export function AccountRefreshError({ message }: { message: string }) {
  return <p className="acct-note acct-note-bad" role="status">Could not request a fresh account reading: {message}</p>;
}

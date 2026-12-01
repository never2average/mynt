// The customer's page: the deposit's disclosures from Mynt, accepted before the deposit is opened.
import { useEffect, useState } from "react";
import { createMyntBrowserClient } from "mynt-sdk/browser";

export function App() {
  const [disclosures, setDisclosures] = useState<{ id: string; title: string; text: string }[]>([]);
  const [accepted, setAccepted] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    (async () => {
      const session = await fetch("/api/session", { method: "POST", credentials: "include" });
      if (!session.ok) return setError("Please sign in.");
      const { client_secret } = await session.json();
      const mynt = createMyntBrowserClient({ clientSecret: client_secret });
      setDisclosures(await mynt.disclosures("fixed-deposit"));
    })().catch(() => setError("Something went wrong. Try again."));
  }, []);

  async function accept() {
    const session = await fetch("/api/session", { method: "POST", credentials: "include" });
    const { client_secret } = await session.json();
    const mynt = createMyntBrowserClient({ clientSecret: client_secret });
    await mynt.acceptDisclosures("fixed-deposit", disclosures.map((d) => d.id));
    setAccepted(true);
  }

  if (error) return <p role="alert">{error}</p>;
  return (
    <main>
      <h1>Open a fixed deposit</h1>
      {disclosures.map((d) => (
        <section key={d.id}>
          <h2>{d.title}</h2>
          <p>{d.text}</p>
        </section>
      ))}
      <button disabled={!disclosures.length || accepted} onClick={accept}>
        {accepted ? "Accepted" : "I have read and accept these"}
      </button>
    </main>
  );
}

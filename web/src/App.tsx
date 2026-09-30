import { useEffect, useState } from "react";
import { BrowserRouter, Link, Route, Routes } from "react-router-dom";
import { getToken, setToken, UNAUTHORIZED_EVENT } from "@/lib/api";
import RcaListPage from "@/pages/RcaListPage";
import RcaPage from "@/pages/RcaPage";

function TokenPrompt({ onSaved }: { onSaved: () => void }) {
  const [value, setValue] = useState("");
  return (
    <form
      className="mx-auto mt-24 max-w-sm px-4"
      onSubmit={(e) => {
        e.preventDefault();
        setToken(value.trim());
        onSaved();
      }}
    >
      <h1 className="text-lg font-semibold">Buglens</h1>
      <label htmlFor="token" className="mt-4 block text-sm text-zinc-600 dark:text-zinc-400">
        Admin token (<span className="font-mono">BUGLENS_ADMIN_TOKEN</span>)
      </label>
      <input
        id="token"
        type="password"
        autoFocus
        value={value}
        onChange={(e) => setValue(e.target.value)}
        className="mt-1 w-full rounded-md border border-zinc-300 bg-transparent px-3 py-2 text-sm dark:border-zinc-700"
      />
      <button
        type="submit"
        disabled={!value.trim()}
        className="mt-3 w-full rounded-md bg-brand-500 px-3 py-2 text-sm font-medium text-zinc-950 hover:bg-brand-400 disabled:opacity-50"
      >
        Continue
      </button>
    </form>
  );
}

export default function App() {
  const [hasToken, setHasToken] = useState(() => !!getToken());

  useEffect(() => {
    const onUnauthorized = () => setHasToken(false);
    window.addEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
    return () => window.removeEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
  }, []);

  if (!hasToken) return <TokenPrompt onSaved={() => setHasToken(true)} />;

  return (
    <BrowserRouter>
      <header className="border-b border-zinc-200 dark:border-zinc-800">
        <div className="mx-auto flex max-w-4xl items-center justify-between px-4 py-3">
          <Link to="/" className="font-semibold">Buglens</Link>
          <button
            onClick={() => {
              setToken(null);
              setHasToken(false);
            }}
            className="text-xs text-zinc-500 hover:underline"
          >
            Sign out
          </button>
        </div>
      </header>
      <main className="mx-auto max-w-4xl px-4 py-6">
        <Routes>
          <Route path="/" element={<RcaListPage />} />
          <Route path="/rca/:id" element={<RcaPage />} />
        </Routes>
      </main>
    </BrowserRouter>
  );
}

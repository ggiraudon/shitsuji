/** The agent's live desktop, which S67 puts here (U6). */
export function ComputerPage() {
  return (
    <section className="card placeholder" aria-labelledby="computer-title">
      <h1 id="computer-title">Computer</h1>
      <p className="lede">
        The agent&rsquo;s desktop will appear here, watch-only until you take control. It arrives in
        a later step; the viewer at <code>/desktop</code> still works.
      </p>
    </section>
  );
}

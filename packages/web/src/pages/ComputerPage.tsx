import { useSearchParams } from 'react-router-dom';
import { ComputerView } from '../computer/ComputerView';

/**
 * The Computer tab (U6, S67): the agent's live desktop through the S51 relay. `?take=1` is how a
 * takeover request in the chat lands here with the keyboard on Take control.
 */
export function ComputerPage() {
  const [params] = useSearchParams();
  const takeControl = params.get('take') === '1';

  return (
    <section className="page-section" aria-labelledby="computer-title">
      <h1 id="computer-title">Computer</h1>
      <p className="lede">
        Watch the agent work, or take control when it asks. It is watch-only until you take it.
      </p>
      <ComputerView autoFocusTake={takeControl} />
    </section>
  );
}

import { HeaderControls } from "../components/living/Header";

/** The design pages' own heading: the way back to the catalogue, the language and the theme. */
export function PreviewHeader() {
  return <header className="lr-top">
    <a href="/__tooltip-preview">Piik UI</a>
    <HeaderControls appControl={null} diagnostics={false} />
  </header>;
}

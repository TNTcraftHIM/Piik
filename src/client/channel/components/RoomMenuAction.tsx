import { Glyph, type GlyphName } from "../../ui/icons";

export function RoomMenuAction({ label, name, icon, onClick }: {
  label: string; name?: string; icon: GlyphName; onClick(): void;
}) {
  return <button type="button" role="menuitem" tabIndex={-1} aria-haspopup="dialog" aria-label={name}
    className="lr-choice-menu-item" onClick={onClick}>
    <Glyph name={icon} size={16} /><span>{label}</span>
  </button>;
}

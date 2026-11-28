# FRACTURE Custom Artwork Pipeline (`assets/portraits/`)

Drop painted character portrait images into this folder using the exact lowercase Role filenames below. **FRACTURE v5.0** automatically detects them (both locally via `file://` or `localhost:3000` and live on Render via `/assets/portraits/...`) and upgrades all Forge cards, Inspector busts, Split Duel Forecasts, Crit Cut-Ins, and **3D HD-2D Standee** board pieces—falling back seamlessly to built-in illustrated busts for any file not yet added:

- `vanguard.png` *(optional wound variants: `vanguard_bloodied.png`, `vanguard_critical.png`)*
- `striker.png` *(optional wound variants: `striker_bloodied.png`, `striker_critical.png`)*
- `arcanist.png` *(optional wound variants: `arcanist_bloodied.png`, `arcanist_critical.png`)*
- `catalyst.png` *(optional wound variants: `catalyst_bloodied.png`, `catalyst_critical.png`)*
- `saboteur.png` *(optional wound variants: `saboteur_bloodied.png`, `saboteur_critical.png`)*

Recommended aspect ratio: **1:1 square** (`512×512` or `1024×1024` `.png`).

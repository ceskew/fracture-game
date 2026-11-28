# FRACTURE Custom Artwork Pipeline (`assets/portraits/`)

Drop painted character portrait images (`.jpg`, `.png`, or `.webp` — right-clicking images in chat saves `.jpg`, which works automatically!) into this folder using the exact lowercase filenames below. **FRACTURE v5.0** automatically detects them locally (`file://` and `localhost:3000`) and live on Render (`/assets/portraits/...`), dynamically swapping each fighter's portrait and **3D HD-2D Standee** across **Fresh**, **Bloodied**, and **Critical** Wound-Dial tiers:

| Role | Fresh (>66% HP) | Bloodied (34%–66% HP) | Critical (≤33% HP Awakening) |
| :--- | :--- | :--- | :--- |
| **Vanguard** | `vanguard.jpg` *(or `.png`)* | `vanguard_bloodied.jpg` | `vanguard_critical.jpg` |
| **Striker** | `striker.jpg` *(or `.png`)* | `striker_bloodied.jpg` | `striker_critical.jpg` |
| **Arcanist** | `arcanist.jpg` *(or `.png`)* | `arcanist_bloodied.jpg` | `arcanist_critical.jpg` |
| **Catalyst** | `catalyst.jpg` *(or `.png`)* | `catalyst_bloodied.jpg` | `catalyst_critical.jpg` |
| **Saboteur** | `saboteur.jpg` *(or `.png`)* | `saboteur_bloodied.jpg` | `saboteur_critical.jpg` |

# Aurora — Simulador de Barco e Mar

**Demo online (GitHub Pages):** https://gabrielsantoslima.github.io/aurora-ocean-simulator/

Simulador oceânico em tempo real feito com **Three.js**, com iate procedural, oceano Gerstner, reflexos planares, espuma dinâmica, esteira de Kelvin, spray, céu atmosférico com nuvens e áudio procedural.

> *Aurora is a real-time realistic boat and ocean wave simulator built with Three.js: procedural yacht, Gerstner waves, planar reflections, dynamic foam and Kelvin wake, spray, atmospheric sky with volumetric clouds and procedural audio.*

## Rodar

```bash
npm install
npm run dev -- --host 0.0.0.0
```

Acesse `http://localhost:5173/` (ou pelo IP da máquina na rede local, na porta `5173`).

Build de produção:

```bash
npm run build
npm run preview
```

Publicar no GitHub Pages (envia o conteúdo de `dist/` para a branch `gh-pages`):

```bash
npm run deploy
```

## Controles

| Ação | Teclado | Tela sensível (toque) |
| --- | --- | --- |
| Acelerar / desacelerar | `W` / `S` (ou `↑` / `↓`) | arraste para cima / baixo |
| Virar bombordo / boreste | `A` / `D` (ou `←` / `→`) | arraste para a esquerda / direita |
| Câmeras | `1` Perseguição · `2` Cinema · `3` Proa · `4` Livre | botões no HUD |
| Reposicionar o barco | `R` | botão “Reposicionar” |
| Som | `M` | botão “Som” |
| Mostrar/ocultar ajustes | `H` | botão “Ajustes” |

Na câmera **Livre**, arraste para orbitar e use a roda do mouse para aproximar/afastar.

## Ajustes

- **Cenas:** Dourado, Meio-dia, Tempestade e Crepúsculo.
- **Horário:** posição do sol, atmosfera, exposição e iluminação.
- **Altura das ondas:** de 0,3 m a 3,6 m (altura significativa aproximada).
- **Vento:** altera o chop, a inclinação das ondas e a quebra das cristas.
- **Nuvens:** cobertura de nuvens do céu volumétrico.

## Estrutura

- `src/ocean.js` — malha radial do oceano, ondas Gerstner (GPU + CPU), shader de água/espuma/esteira e rastro de Kelvin.
- `src/environment.js` — céu `Sky` com nuvens, sol, luzes, PMREM e gradação de cor.
- `src/boat.js` — iate procedural, flutuação com molas amortecidas, direção e propulsão.
- `src/spray.js` — partículas de spray de proa e névoa dos motores.
- `src/textures.js` — texturas procedurais (normais de água, espuma, teca, nome do barco).
- `src/audio.js` — motor, mar e vento sintetizados via Web Audio.
- `src/main.js` — loop, câmeras, HUD e interações.

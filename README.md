# Jingle Globe

Build a Christmas snow globe with your friends. Make a little you, build a gingerbread house, leave a note behind the door, then share the link so your friends can move in.

![Jingle Globe](docs/share.jpg)

## What you can do

- Make a character and a house with your own colours, patterns, lights and hand-piped icing
- Leave notes, write back, throw snowballs, ring doorbells and leave presents
- Hang ornaments on one shared tree and build one shared snowman
- Draw in the frost on the glass
- Tap out a bell tune and share it
- Place trees, lamps, animals, a carousel and more, anywhere in the snow
- Choose where the globe lives, what falls when you shake it, its base and its music
- Light the whole village up together, whenever you like

## How it is made

Three.js for the globe, glass, snow and light. The detailed models were made with Nano Banana 3 and Tripo H3.5 on [fal](https://fal.ai), the places with Nano Banana 3, the music with CassetteAI and the sounds with ElevenLabs. Characters, trees and small objects are built in code.

## Run it

```
npm install
npm run dev
```

`docs/` is the finished site. `functions/` is the small API that saves shared globes, and it runs on Cloudflare Pages with a D1 database bound as `DB`. Without the API the site still works, but globes stay on your own device.

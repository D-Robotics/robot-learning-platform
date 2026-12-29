// Generate from the same pinned classroom samples as the server's preset editor.
import { writeFile } from 'node:fs/promises';
delete process.env.RDK_ORIGINMAN_MOTION_DIR;
const { listOriginmanMotion, readOriginmanMotionPlayback } =
  await import('../dist-server/server/sim2real/originman-motion.js');
const { presets } = await listOriginmanMotion();
for (const { id } of presets) {
  const { playback: clip } = await readOriginmanMotionPlayback({ presetId: id });
  if (clip.stride !== 1 || clip.frames !== clip.jointPos.length) throw Error(id);
  const { jointNames: joints, jointPos: frames, stance, trajectorySha256, fps } = clip;
  await writeFile(
    new URL('../services/sim2real-web/public/lessons/' + id + '.json', import.meta.url),
    JSON.stringify({ id, fps, joints, stance, frames, trajectorySha256, simulationOnly: true }) +
      '\n',
  );
}

import {makeProject} from '@motion-canvas/core';

import reveal from './scenes/reveal?scene';
import hemoglobin from './scenes/hemoglobin?scene';
import benchmarks from './scenes/benchmarks?scene';
import posters from './scenes/posters?scene';
import terminal from './scenes/terminal?scene';
import closing from './scenes/closing?scene';

/** Silent on its own. `make-audio.mjs` writes the soundtrack to pass with `--audio`. */
export default makeProject({
  name: 'hgb-launch',
  scenes: [reveal, hemoglobin, benchmarks, posters, terminal, closing],
});

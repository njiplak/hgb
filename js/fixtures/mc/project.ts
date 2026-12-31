import {makeProject} from '@motion-canvas/core';

import first from './first?scene';
import second from './second?scene';

export default makeProject({name: 'mc-fixture', scenes: [first, second]});

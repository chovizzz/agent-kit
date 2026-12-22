/** Worker 用例(WK01–WK13 等)在内存对象原语上跑(缺省套件)。 */
import { memLab } from './mem-lab.js';
import { describeWorkerSuite } from './suite.js';

describeWorkerSuite(memLab);

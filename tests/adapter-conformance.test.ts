import { connectorConformance } from './connector-conformance.js';
import { jiraConformance, storyboardConformance, storyboardWithoutOptionalCapabilities } from './adapter-conformance-fixtures.js';

connectorConformance(storyboardConformance);
connectorConformance(jiraConformance);
connectorConformance(storyboardWithoutOptionalCapabilities);

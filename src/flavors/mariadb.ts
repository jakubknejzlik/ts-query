import { FlavorCapabilities, flavorCapabilities } from "../capabilities";
import { MySQLFlavor } from "./mysql";

/** Renders queries like MySQL; the schema syntax and the catalog differ. */
export class MariaDBFlavor extends MySQLFlavor {
  readonly capabilities: FlavorCapabilities = flavorCapabilities.mariadb;
}

# Sincronización de inventario

## Contexto

El módulo de inventario copia las existencias del almacén principal al almacén secundario cada noche.

## Historias

- H1. Como encargado de almacén quiero ver las mismas existencias en los dos almacenes.
- H2. Como encargado de almacén quiero que una baja se refleje en el almacén secundario.

## Criterios de aceptación

- **CA1 (H1):** Cada artículo del almacén principal aparece en el almacén secundario tras la copia nocturna.
- CA2 (H2). Un artículo dado de baja desaparece del almacén secundario en la siguiente copia.
- **CA3.** Un conflicto de existencias se anota en el registro de la copia.

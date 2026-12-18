BASES TÉCNICAS DEL SISTEMA DE GESTIÓN DE FLOTAS
Documento de ejemplo, versión 1.0
Texto generado para pruebas; no describe ningún proyecto real.

<!-- página 1 -->

1. ANTECEDENTES
La entidad contratante opera una flota de vehículos de transporte que presta
servicio a varias zonas. Hoy el control de la flota se lleva en hojas de
cálculo y en registros de papel, lo que dificulta conocer el estado real de
cada unidad.

El presente documento describe el alcance del sistema que se desea contratar.
Los módulos que forman el sistema son los siguientes:
● Despacho
● Mantenimiento
● Facturación
● Reportes

<!-- página 2 -->

2. ALCANCE GENERAL
El oferente deberá entregar el sistema instalado, configurado y en operación.
La entidad contratante deberá facilitar el acceso a las instalaciones y a los
datos históricos de la flota.
Nota: el sistema deberá funcionar también en dispositivos móviles, según el
anexo de plataformas, que no forma parte de esta convocatoria.

ETAPA I

MÓDULO DESPACHO
El módulo de despacho gestiona la asignación diaria de vehículos y conductores.

SUBMÓDULO ASIGNACIÓN DE RUTAS
El sistema debe permitir asignar rutas a los vehículos de la flota y modificarlas
durante la jornada. Las rutas se deben poder consultar por conductor y por
zona. Se requiere que el sistema avise al despachador cuando un vehículo se
desvíe de la ruta asignada.
El sistema deberá calcular automáticamente la ruta más corta entre dos puntos
de la zona de servicio.
El despachador podrá reasignar una ruta a otro vehículo sin cerrar la jornada.
Sería deseable que el sistema sugiera rutas alternativas cuando haya cierres
viales.
El sistema no debe permitir asignar dos vehículos a la misma ruta en el mismo
horario.

<!-- página 3 -->

SUBMÓDULO CONTROL DE CONDUCTORES
Alcances:
● Registrar los datos personales y la licencia de cada conductor.
● Controlar las horas de conducción y los descansos obligatorios.
● Emitir alertas cuando una licencia esté próxima a vencer.
● Consultar el historial de infracciones de cada conductor.
El módulo debe de generar un reporte diario de la jornada de cada conductor. La
información se debe conservar durante cinco años como mínimo.

El sistema debe registrar la hora de salida y de llegada de cada vehículo, y
debe notificar al despachador cuando el tiempo de llegada supere el
tiempo programado.

MÓDULO MANTENIMIENTO
El módulo de mantenimiento controla el estado mecánico de las unidades.

SUBMÓDULO PLAN DE MANTENIMIENTO PREVENTIVO
El sistema deberá programar los mantenimientos preventivos según el kilometraje
o el tiempo de uso de cada vehículo. Cuando el sistema detecte un manteni-
miento vencido, deberá bloquear la asignación del vehículo a nuevas rutas.
El sistema deberá notificar al responsable del taller cuando una orden de
trabajo lleve abierta más de siete días, y deberá conservar el historial de
<!-- página 3b -->
cada orden durante todo el contrato.
Que permita registrar las piezas reemplazadas y su costo en cada orden de
trabajo.
Los reportes de mantenimiento podrán exportarse a hoja de cálculo.
El proveedor del sistema deberá, al menos, realizar las siguientes funciones:
● Programar los mantenimientos por vehículo.
● Mantener el inventario de refacciones.
● Alertar sobre refacciones por debajo del mínimo.

<!-- página 4 -->

ETAPA II

MÓDULO FACTURACIÓN
El módulo de facturación debe emitir las facturas del servicio prestado a cada
zona y debe llevar el control de los cobros pendientes.
El sistema debe permitir registrar pagos parciales y emitir el comprobante
correspondiente. El sistema debe permitir registrar pagos parciales y emitir el
comprobante correspondiente.
Se debe poder anular una factura con la autorización de un supervisor.
Es deseable que el sistema integre una pasarela de pagos en línea.

MÓDULO REPORTES

MÓDULO ADMINISTRACIÓN
El sistema debe contar con un esquema de usuarios y permisos por rol. Todas las
acciones de los usuarios se deben registrar en una bitácora de auditoría.
La contraseña de cada usuario se debe almacenar cifrada y nunca debe mostrarse
en pantalla.
El sistema deberá ofrecer una API documentada para integrarse con otros
sistemas de la entidad contratante.
La experiencia de usuario debe ser consistente en todo el sistema. Los tiempos
de respuesta deben ser menores a dos segundos en el ochenta por ciento de las
consultas.

CONSIDERACIONES FINALES
Los plazos de entrega se detallan en el calendario de la propuesta económica.
Las propuestas se evaluarán conforme a los criterios publicados.

# Fleet Tracking Platform: Requirements

Sample text generated for tests; it describes no real project.

## 1. Introduction
This document lists what the platform has to do. It is written for the
delivery team and for the customer.
Note: the platform shall also work offline; this is informative only and is
planned for a later release.

## 2. Functional requirements

### 2.1 Vehicle tracking
The system shall record the position of every vehicle at least once per minute.
The system MUST reject position reports older than 24 hours.
The system SHOULD display the last known position when a vehicle is offline.
The system MAY provide a map export in a standard format.

| ID | Requirement |
|----|-------------|
| FR-1 | The system shall allow an administrator to define geofences. |
| FR-2 | The system shall alert a dispatcher when a vehicle leaves a geofence. |
| FR-3 | Geofence alerts are delivered by email and in the dashboard. |

### 2.2 Reporting
- The system shall generate a daily distance report for each vehicle.
- Reports shall be available in CSV and PDF format.

When a report is requested, the system shall return it within ten seconds.

#### 2.2.1 Scheduling
While a vehicle is in maintenance, the system shall exclude it from route planning.

## 3. Non-functional requirements
The platform must support at least 500 concurrent users.
The platform should recover from a node failure within five minutes.
The platform must not store payment card numbers.

## 4. Acceptance criteria
- AC-1: A dispatcher can create a geofence in under one minute.
- AC-2: Exporting a daily report for 100 vehicles completes in under ten seconds.
- AC-3: An alert reaches the dispatcher within thirty seconds of a geofence exit.

```gherkin
Feature: Geofence alerts
  Scenario: Vehicle leaves a geofence
    Given a geofence around the depot
    When a tracked vehicle leaves it
    Then the dispatcher receives an alert
```

## 5. Data requirements
- Position data must be retained for 12 months.
- Audit records shall be kept for 5 years.

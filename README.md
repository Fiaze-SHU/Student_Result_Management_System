# Student Result Management System

A full-stack Student Result Management System built with Node.js, Express, MySQL, server-side sessions, and a vanilla HTML/CSS/JavaScript frontend. The application supports the complete academic result workflow, from department and course setup to mark submission, tabulation, approval, publication, and student result viewing.

## Overview

This project is designed for academic institutions that need a structured result processing system with clear role separation. Each user sees a dashboard based on their responsibility, and the system keeps result-related workflows organized through database-backed approvals, submissions, and audit records.

The application starts from a login page and redirects users to their assigned dashboard after authentication.

## Key Features

- Secure login with session-based authentication.
- Role-based access for Admin, Student, Teacher, Tabulator, Exam Coordinator, and Chairman.
- Department, batch, semester, course, grading, and user management.
- Course offering and enrollment management.
- Component mark entry for attendance, class tests, midterm, lab performance, and assessments.
- First examiner, second examiner, and third examiner result workflows.
- Mark submission locking and unlock request handling.
- Tabulation verification and final result generation.
- Result approval and publication workflow.
- Retake and improvement result processing.
- Student result viewing with SGPA, CGPA, printable result cards, and graduation status.
- Audit logging for important system actions.

## User Roles

### Admin

The Admin manages the foundation of the system, including departments, batches, semesters, users, courses, grading rules, course offerings, enrollments, tabulators, coordinators, and chairmen.

### Student

Students can view their profile, registered courses, notices, published semester results, printable result cards, SGPA, CGPA, and graduation status.

### Teacher

Teachers can view assigned courses, enter component marks, submit first examiner marks, and request mark unlocks when corrections are required.

### Tabulator

Tabulators can enter second examiner marks, manage discrepancy workflows, request third examiner review, enter third examiner marks, submit tabulation work, and handle retake mark processing.

### Exam Coordinator

The Exam Coordinator manages semester-level result processing, deadlines, unlock requests, third examiner decisions, tabulation verification, result generation, and result forwarding.

### Chairman

The Chairman reviews final results, approves publication decisions, and handles chairman-level decisions for retake and improvement results.

## Tech Stack

- Node.js
- Express.js
- MySQL
- mysql2
- express-session
- bcryptjs
- dotenv
- HTML
- Tailwind CSS CDN
- Vanilla JavaScript

## Project Structure

```text
config/          Database configuration
controllers/     Route handler logic
database/        SQL schema and database enhancement scripts
middlewares/     Authentication, role, and audit middleware
routes/          API route definitions
services/        Business logic for result, grading, CGPA, audit, and retake flows
views/           Frontend pages for role-based dashboards
server.js        Express application entry point
package.json     Project metadata, dependencies, and scripts
```

## Requirements

Before running the project, make sure the following are installed:

- Node.js
- npm
- MySQL Server

## Environment Configuration

Create a `.env` file in the project root. You can copy the values from `.env.example` and update them for your local machine.

```env
PORT=3000
DB_HOST=localhost
DB_USER=root
DB_PASSWORD=your_mysql_password
DB_NAME=student_result_management_system
DB_PORT=3307
SESSION_SECRET=change_this_secret
```

If your MySQL server runs on the default port, use:

```env
DB_PORT=3306
```

## Installation

Install project dependencies:

```bash
npm install
```

## Database Setup

Import the main database schema:

```bash
mysql -u root -p < database/schema.sql
```

The schema creates the `student_result_management_system` database and includes the default admin account.

Optionally import the enhancement script for reporting views and database helpers:

```bash
mysql -u root -p student_result_management_system < database/db_enhancements.sql
```

You can also import these SQL files using phpMyAdmin, MySQL Workbench, or another database client.

## Running the Application

Start the development server:

```bash
npm run dev
```

For normal Node execution:

```bash
npm start
```

Open the application in your browser:

```text
http://localhost:3000
```

## Default Login

After importing the schema, use the default admin account:

```text
Email: admin@example.com
Password: admin123
```

Use the admin dashboard to create departments, batches, teachers, students, courses, semesters, grading rules, and academic assignments.

## Main Workflow

1. Admin creates academic structure: departments, batches, semesters, courses, and grading rules.
2. Admin creates users and assigns teachers, coordinators, chairmen, and tabulators.
3. Admin creates course offerings and enrolls students.
4. Teachers enter and submit component marks and first examiner marks.
5. Tabulators enter second examiner marks and manage discrepancy cases.
6. Third examiner workflow is triggered when required.
7. Exam Coordinator verifies tabulation and generates result batches.
8. Chairman reviews and approves publication.
9. Students view published results and printable result cards.

## API Route Groups

```text
/auth              Login and logout
/api/auth          Authentication API
/api/session       Current logged-in session
/api/admin         Admin management features
/api/teacher       Teacher course and mark features
/api/student       Student profile, courses, notices, and results
/api/marks         Mark unlock request features
/api/tabulator     Tabulation and examiner workflows
/api/coordinator   Coordinator result processing workflows
/api/chairman      Chairman approval and publication workflows
/api/results       Result batch and result detail access
```

## Useful Commands

```bash
npm run dev      # Start development server with nodemon
npm start        # Start application with Node
npm run check    # Check server.js syntax
```

## Security Notes

- Passwords are stored as bcrypt hashes.
- Sessions are managed with `express-session`.
- API routes use authentication and role-based middleware.
- Important actions are recorded through the audit logging service.
- Student result access is separated from internal examiner mark processing.

## Current Snapshot Notes

- The available database files are `schema.sql` and `db_enhancements.sql`.
- The current project snapshot includes `seed:academic`, `audit:academic`, and `test` scripts in `package.json`, but the referenced script files are not present in the `database/` folder.
- Use the imported schema and Admin dashboard to create real academic data.

## License

This project is intended for academic and learning purposes.
